import CoreVideo
import CWebM
import Foundation
import VideoToolbox

/// Turns decoded pictures into the pixel buffers the encoder takes: one size, one color space.
/// Screen and call recordings can change size midway; those pictures are fitted inside the output.
final class PictureRenderer {
  private let width: Int
  private let height: Int
  private let containerMatrix: CWebMMatrix
  private let sourceWidth: Int
  private let sourceHeight: Int
  private var transfer: VTPixelTransferSession?
  private var sourcePool: CVPixelBufferPool?
  private var sourceLayout: Layout?

  private struct Layout: Equatable {
    let width: Int
    let height: Int
    let fullRange: Bool
  }

  /// `width` and `height` are the output's, in the shape the source is shown in.
  init(width: Int, height: Int, sourceWidth: Int, sourceHeight: Int, containerMatrix: Int64) {
    self.width = width
    self.height = height
    self.sourceWidth = sourceWidth
    self.sourceHeight = sourceHeight
    self.containerMatrix = switch containerMatrix {
    case 1: CWebMMatrix709
    case 5, 6: CWebMMatrix601
    case 9: CWebMMatrix2020
    default: CWebMMatrixUnknown
    }
  }

  func render(_ picture: CWebMPicture, from pool: CVPixelBufferPool?) throws -> CVPixelBuffer {
    guard let pool else { throw WebMVideoConversionError.writerFailed }
    // H.264 needs even sides. Leaving out the last row or column of an odd picture keeps the rest
    // sharp, where scaling it would soften everything.
    let keepsSourceSize = Int(picture.width) == sourceWidth && Int(picture.height) == sourceHeight
    var picture = picture
    if picture.width > 1 { picture.width &= ~1 }
    if picture.height > 1 { picture.height &= ~1 }
    let layout = Layout(width: Int(picture.width), height: Int(picture.height), fullRange: picture.full_range)
    let matrix = matrix(of: picture)
    let output = try makeBuffer(from: pool)
    if layout == Layout(width: width, height: height, fullRange: false), matrix == CWebMMatrix709 {
      try copy(picture, to: output)
      tag(output, matrix: matrix)
      return output
    }

    let source = try makeBuffer(from: sourcePool(for: layout))
    try copy(picture, to: source)
    tag(source, matrix: matrix)
    let session = try transferSession()
    // The source's own size fills the output, which already has its shape on screen.
    VTSessionSetProperty(
      session, key: kVTPixelTransferPropertyKey_ScalingMode,
      value: keepsSourceSize ? kVTScalingMode_Normal : kVTScalingMode_Letterbox
    )
    guard VTPixelTransferSessionTransferImage(session, from: source, to: output) == noErr else {
      throw WebMVideoConversionError.writerFailed
    }
    return output
  }

  /// The stream's own color matrix, then the container's, then what browsers assume without one.
  private func matrix(of picture: CWebMPicture) -> CWebMMatrix {
    if picture.matrix != CWebMMatrixUnknown { return picture.matrix }
    if containerMatrix != CWebMMatrixUnknown { return containerMatrix }
    return picture.height >= 720 ? CWebMMatrix709 : CWebMMatrix601
  }

  private func copy(_ picture: CWebMPicture, to buffer: CVPixelBuffer) throws {
    guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { throw WebMVideoConversionError.writerFailed }
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let luma = CVPixelBufferGetBaseAddressOfPlane(buffer, 0),
          let chroma = CVPixelBufferGetBaseAddressOfPlane(buffer, 1)
    else {
      throw WebMVideoConversionError.writerFailed
    }
    var picture = picture
    cwebm_picture_copy_nv12(
      &picture,
      luma.assumingMemoryBound(to: UInt8.self), CVPixelBufferGetBytesPerRowOfPlane(buffer, 0),
      chroma.assumingMemoryBound(to: UInt8.self), CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
    )
  }

  private func tag(_ buffer: CVPixelBuffer, matrix: CWebMMatrix) {
    let value = switch matrix {
    case CWebMMatrix601: kCVImageBufferYCbCrMatrix_ITU_R_601_4
    case CWebMMatrix2020: kCVImageBufferYCbCrMatrix_ITU_R_2020
    default: kCVImageBufferYCbCrMatrix_ITU_R_709_2
    }
    CVBufferSetAttachment(buffer, kCVImageBufferYCbCrMatrixKey, value, .shouldPropagate)
    CVBufferSetAttachment(
      buffer, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate
    )
    CVBufferSetAttachment(
      buffer, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, .shouldPropagate
    )
  }

  private func makeBuffer(from pool: CVPixelBufferPool) throws -> CVPixelBuffer {
    var buffer: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess, let buffer else {
      throw WebMVideoConversionError.writerFailed
    }
    return buffer
  }

  private func sourcePool(for layout: Layout) throws -> CVPixelBufferPool {
    if let sourcePool, layout == sourceLayout { return sourcePool }
    let attributes: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: layout.fullRange
        ? kCVPixelFormatType_420YpCbCr8BiPlanarFullRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferWidthKey as String: layout.width,
      kCVPixelBufferHeightKey as String: layout.height,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ]
    var pool: CVPixelBufferPool?
    guard CVPixelBufferPoolCreate(nil, nil, attributes as CFDictionary, &pool) == kCVReturnSuccess, let pool else {
      throw WebMVideoConversionError.writerFailed
    }
    sourcePool = pool
    sourceLayout = layout
    return pool
  }

  private func transferSession() throws -> VTPixelTransferSession {
    if let transfer { return transfer }
    var session: VTPixelTransferSession?
    guard VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &session) == noErr, let session else {
      throw WebMVideoConversionError.writerFailed
    }
    VTSessionSetProperty(
      session, key: kVTPixelTransferPropertyKey_DestinationYCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2
    )
    transfer = session
    return session
  }
}
