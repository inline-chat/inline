import Foundation
import GRDB
import InlineProtocol
import Logger

/// Generates a temporary server-facing media ID without ever entering the
/// positive range reserved for server records.
func makeTemporaryLocalMediaID() -> Int64 {
  Int64.random(in: Int64.min ... -1)
}

// MARK: - Photo

public struct Photo: Codable, Equatable, Hashable, Sendable, Identifiable, FetchableRecord, PersistableRecord {
  // Local auto-incremented ID
  public var id: Int64?

  // Server-provided ID (or temporary ID before upload)
  public var photoId: Int64

  public var date: Date
  public var format: ImageFormat
  /// Some part of the photo is see-through; nil when not known.
  public var transparent: Bool?

  public enum Columns {
    public  static let id = Column(CodingKeys.id)
    public  static let photoId = Column(CodingKeys.photoId)
    public  static let date = Column(CodingKeys.date)
    public  static let format = Column(CodingKeys.format)
    public  static let transparent = Column(CodingKeys.transparent)
  }

  public init(
    id: Int64? = nil,
    photoId: Int64,
    date: Date = Date(),
    format: ImageFormat,
    transparent: Bool? = nil
  ) {
    self.id = id
    self.photoId = photoId
    self.date = date
    self.format = format
    self.transparent = transparent
  }
}

// MARK: - PhotoSize

public struct PhotoSize: Codable, Sendable, Equatable, Hashable, Identifiable, FetchableRecord, PersistableRecord {
  public var id: Int64?
  public var photoId: Int64
  public var type: String // "b", "c", "d", "f", "s", etc.
  public var width: Int?
  public var height: Int?
  public var size: Int?
  public var bytes: Data?
  public var cdnUrl: String?
  public var localPath: String?
  /// The server identity of this exact stored size, for native downloads. Nil for stripped
  /// bytes and for rows saved before the server sent it.
  public var fileUniqueId: String?

  public enum Columns {
    static let id = Column(CodingKeys.id)
    static let photoId = Column(CodingKeys.photoId)
    static let type = Column(CodingKeys.type)
    static let width = Column(CodingKeys.width)
    static let height = Column(CodingKeys.height)
    static let size = Column(CodingKeys.size)
    static let bytes = Column(CodingKeys.bytes)
    static let cdnUrl = Column(CodingKeys.cdnUrl)
    static let localPath = Column(CodingKeys.localPath)
    static let fileUniqueId = Column(CodingKeys.fileUniqueId)
  }

  public init(
    id: Int64? = nil,
    photoId: Int64,
    type: String = "f",
    width: Int? = nil,
    height: Int? = nil,
    size: Int? = nil,
    bytes: Data? = nil,
    cdnUrl: String? = nil,
    localPath: String? = nil,
    fileUniqueId: String? = nil
  ) {
    self.id = id
    self.photoId = photoId
    self.type = type
    self.width = width
    self.height = height
    self.size = size
    self.bytes = bytes
    self.cdnUrl = cdnUrl
    self.localPath = localPath
    self.fileUniqueId = fileUniqueId
  }
}

// MARK: - Video

public struct Video: Codable, Sendable, Equatable, Hashable, Identifiable, FetchableRecord, PersistableRecord {
  // Local auto-incremented ID
  public var id: Int64?

  // Server-provided ID (or temporary ID before upload)
  public var videoId: Int64

  public var date: Date
  public var width: Int?
  public var height: Int?
  public var duration: Int?
  public var size: Int?
  public var thumbnailPhotoId: Int64?
  public var cdnUrl: String?
  public var localPath: String?
  public var isAnimated: Bool = false
  public var hasAudio: Bool? = nil

  public enum Columns {
    public static let id = Column(CodingKeys.id)
    public static let videoId = Column(CodingKeys.videoId)
    public static let date = Column(CodingKeys.date)
    public static let width = Column(CodingKeys.width)
    public static let height = Column(CodingKeys.height)
    public static let duration = Column(CodingKeys.duration)
    public static let size = Column(CodingKeys.size)
    public static let thumbnailPhotoId = Column(CodingKeys.thumbnailPhotoId)
    public static let cdnUrl = Column(CodingKeys.cdnUrl)
    public static let localPath = Column(CodingKeys.localPath)
    public static let isAnimated = Column(CodingKeys.isAnimated)
    public static let hasAudio = Column(CodingKeys.hasAudio)
  }
}

public extension Video {
  /// Whether chats call it a GIF. Until GIFs are on, it stays a video to them.
  var isShownAsGif: Bool { isAnimated && ExperimentalFeatureFlags.gifsEnabled }
}

// MARK: - Document

public struct Document: Codable, Sendable, Equatable, Hashable, Identifiable, FetchableRecord, PersistableRecord {
  // Local auto-incremented ID
  public var id: Int64?

  // Server-provided ID (or temporary ID before upload)
  public var documentId: Int64

  public var date: Date
  public var fileName: String?
  public var mimeType: String?
  public var size: Int?
  public var cdnUrl: String?
  private var storedLocalPath: String?
  public var localPath: String? {
    get { storedLocalPath.flatMap { FileHelpers.isPlainCacheName($0) ? $0 : nil } }
    set { storedLocalPath = newValue }
  }
  public var thumbnailPhotoId: Int64?

  private enum CodingKeys: String, CodingKey {
    case id, documentId, date, fileName, mimeType, size, cdnUrl, thumbnailPhotoId
    case storedLocalPath = "localPath"
  }

  init(
    id: Int64? = nil, documentId: Int64, date: Date, fileName: String? = nil,
    mimeType: String? = nil, size: Int? = nil, cdnUrl: String? = nil,
    localPath: String? = nil, thumbnailPhotoId: Int64? = nil
  ) {
    self.id = id
    self.documentId = documentId
    self.date = date
    self.fileName = fileName
    self.mimeType = mimeType
    self.size = size
    self.cdnUrl = cdnUrl
    storedLocalPath = localPath
    self.thumbnailPhotoId = thumbnailPhotoId
  }

  /// Keep a safe extension for Quick Look. The display name never determines the destination.
  func newDownloadCacheName() -> String {
    let id = UUID().uuidString
    guard let fileName, FileHelpers.isPlainCacheName(fileName), !fileName.contains("\\") else { return id }
    let ext = (fileName as NSString).pathExtension
    guard (1 ... 16).contains(ext.utf8.count),
          ext.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) })
    else { return id }
    return id + "." + ext
  }

  public enum Columns {
    static let id = Column(CodingKeys.id)
    static let documentId = Column(CodingKeys.documentId)
    static let date = Column(CodingKeys.date)
    static let fileName = Column(CodingKeys.fileName)
    static let mimeType = Column(CodingKeys.mimeType)
    static let size = Column(CodingKeys.size)
    static let cdnUrl = Column(CodingKeys.cdnUrl)
    static let localPath = Column(CodingKeys.storedLocalPath)
    static let thumbnailPhotoId = Column(CodingKeys.thumbnailPhotoId)
  }
}

// MARK: - Photo Relationships

public extension Photo {
  static let sizes = hasMany(PhotoSize.self)

  var sizes: QueryInterfaceRequest<PhotoSize> {
    request(for: Photo.sizes)
  }
}

// MARK: - PhotoSize Relationships

public extension PhotoSize {
  // Relationship to photo using the local ID
  static let photo = belongsTo(Photo.self, using: ForeignKey(["photoId"], to: ["id"]))

  var photo: QueryInterfaceRequest<Photo> {
    request(for: PhotoSize.photo)
  }
}

// MARK: - Video Relationships

public extension Video {
  static let thumbnail = belongsTo(Photo.self, using: ForeignKey(["thumbnailPhotoId"], to: ["id"]))

  var thumbnail: QueryInterfaceRequest<Photo> {
    request(for: Video.thumbnail)
  }
}

// MARK: - Document Relationships

public extension Document {
  static let thumbnail = belongsTo(Photo.self, using: ForeignKey(["thumbnailPhotoId"], to: ["id"]))

  var thumbnail: QueryInterfaceRequest<Photo> {
    request(for: Document.thumbnail)
  }
}

// MARK: - Conversion From Protocol

public extension Photo {
  static func from(proto: InlineProtocol.Photo) -> Photo {
    Photo(
      photoId: proto.id,
      date: Date(timeIntervalSince1970: TimeInterval(proto.date)),
      format: proto.format.toImageFormat(),
      transparent: proto.hasTransparent ? proto.transparent : nil
    )
  }

  /// Saves an InlineProtocol.Photo and its associated PhotoSize objects into the database.
  /// - Parameters:
  ///   - db: The database connection
  ///   - photo: The InlineProtocol.Photo to save
  /// - Returns: The saved Photo object (with local id and server photoId)
  @discardableResult
  static func savePhotoFromProtocol(_ db: Database, photo protoPhoto: InlineProtocol.Photo) throws -> Photo {
    try Photo.updateFromProtocol(db, protoPhoto: protoPhoto)
  }
}

public extension PhotoSize {
  static func from(proto: InlineProtocol.PhotoSize, photoId: Int64) -> PhotoSize {
    PhotoSize(
      photoId: photoId,
      type: proto.type,
      width: proto.w > 0 ? Int(proto.w) : nil,
      height: proto.h > 0 ? Int(proto.h) : nil,
      size: proto.size > 0 ? Int(proto.size) : nil,
      bytes: proto.bytes.isEmpty ? nil : proto.bytes,
      cdnUrl: proto.cdnURL.isEmpty ? nil : proto.cdnURL,
      fileUniqueId: proto.hasFileUniqueID && !proto.fileUniqueID.isEmpty ? proto.fileUniqueID : nil
    )
  }
}

public extension Video {
  static func from(proto: InlineProtocol.Video, localPhotoId: Int64?) -> Video {
    Video(
      videoId: proto.id,
      date: Date(timeIntervalSince1970: TimeInterval(proto.date)),
      width: proto.w > 0 ? Int(proto.w) : nil,
      height: proto.h > 0 ? Int(proto.h) : nil,
      duration: proto.duration > 0 ? Int(proto.duration) : nil,
      size: proto.size > 0 ? Int(proto.size) : nil,
      thumbnailPhotoId: localPhotoId,
      cdnUrl: proto.cdnURL.isEmpty ? nil : proto.cdnURL,
      isAnimated: proto.hasIsAnimated ? proto.isAnimated : false,
      hasAudio: proto.hasHasAudio_p ? proto.hasAudio_p : nil
    )
  }
}

public extension Document {
  static func from(proto: InlineProtocol.Document, localPhotoId: Int64? = nil) -> Document {
    Document(
      documentId: proto.id,
      date: Date(timeIntervalSince1970: TimeInterval(proto.date)),
      fileName: proto.fileName.isEmpty ? nil : proto.fileName,
      mimeType: proto.mimeType.isEmpty ? nil : proto.mimeType,
      size: proto.size > 0 ? Int(proto.size) : nil,
      cdnUrl: proto.cdnURL.isEmpty ? nil : proto.cdnURL,
      thumbnailPhotoId: localPhotoId
    )
  }
}

// MARK: - Helpers

public extension AppDatabase {
  // Update a photo with the server-provided ID
  static func updatePhotoWithServerId(_ db: Database, localPhoto: Photo, serverId: Int64) throws {
    Log.shared.debug("Updating photo with server ID \(localPhoto) \(serverId)")
    let storedPhotoId = try localPhoto.id.flatMap { try Photo.fetchOne(db, key: $0) }?.photoId
    try remapMediaId(
      db,
      table: "photo",
      column: "photoId",
      localRowId: localPhoto.id,
      oldId: storedPhotoId ?? localPhoto.photoId,
      serverId: serverId,
      references: [("message", "photoId"), ("urlPreview", "photoId")]
    )
  }

  // Update a video with the server-provided ID
  static func updateVideoWithServerId(_ db: Database, localVideo: Video, serverId: Int64) throws {
    let storedVideoId = try localVideo.id.flatMap { try Video.fetchOne(db, key: $0) }?.videoId
    try remapMediaId(
      db,
      table: "video",
      column: "videoId",
      localRowId: localVideo.id,
      oldId: storedVideoId ?? localVideo.videoId,
      serverId: serverId,
      references: [("message", "videoId")]
    )
  }

  // Update a document with the server-provided ID
  static func updateDocumentWithServerId(_ db: Database, localDocument: Document, serverId: Int64) throws {
    let storedDocumentId = try localDocument.id.flatMap { try Document.fetchOne(db, key: $0) }?.documentId
    try remapMediaId(
      db,
      table: "document",
      column: "documentId",
      localRowId: localDocument.id,
      oldId: storedDocumentId ?? localDocument.documentId,
      serverId: serverId,
      references: [("message", "documentId")]
    )
    Log.shared.debug("Updated document with server ID \(serverId)")
  }

  /// Moves a media row from its temporary ID to the server ID together with every row that
  /// references it. The old version cleared one referencing message and read the old ID from the
  /// caller's possibly stale copy, so a second message, a URL preview or a repeated completion
  /// tripped the foreign key and the send failed after the upload had finished.
  private static func remapMediaId(
    _ db: Database,
    table: String,
    column: String,
    localRowId: Int64?,
    oldId: Int64,
    serverId: Int64,
    references: [(table: String, column: String)]
  ) throws {
    // Already moved (a repeated completion): nothing to do.
    guard oldId != serverId else { return }

    let serverRowExists = try Bool.fetchOne(
      db,
      sql: "SELECT EXISTS(SELECT 1 FROM \"\(table)\" WHERE \"\(column)\" = ?)",
      arguments: [serverId]
    ) ?? false

    // The references move with the media row; check the foreign keys once, at commit.
    try db.execute(sql: "PRAGMA defer_foreign_keys = ON")
    if !serverRowExists {
      if let localRowId {
        try db.execute(
          sql: "UPDATE \"\(table)\" SET \"\(column)\" = ? WHERE id = ?",
          arguments: [serverId, localRowId]
        )
      } else {
        try db.execute(
          sql: "UPDATE \"\(table)\" SET \"\(column)\" = ? WHERE \"\(column)\" = ?",
          arguments: [serverId, oldId]
        )
      }
    }
    // When the server's copy is already stored (its echo arrived first), point at that row.
    for reference in references {
      try db.execute(
        sql: "UPDATE \"\(reference.table)\" SET \"\(reference.column)\" = ? WHERE \"\(reference.column)\" = ?",
        arguments: [serverId, oldId]
      )
    }
  }

  // Find a photo by its server ID
  static func findPhotoByServerId(_ db: Database, _ photoId: Int64) throws -> Photo? {
    try Photo.filter(Photo.Columns.photoId == photoId).fetchOne(db)
  }

  // Find a video by its server ID
  static func findVideoByServerId(_ db: Database, _ videoId: Int64) throws -> Video? {
    try Video.filter(Video.Columns.videoId == videoId).fetchOne(db)
  }

  // Find a document by its server ID
  static func findDocumentByServerId(_ db: Database, _ documentId: Int64) throws -> Document? {
    try Document.filter(Document.Columns.documentId == documentId).fetchOne(db)
  }
}

// MARK: - Full Types

/// A view's drawn size in pixels (points × screen scale).
public struct PhotoPixelBox: Hashable, Sendable {
  public var width: Int
  public var height: Int

  public init(width: Int, height: Int) {
    self.width = max(0, width)
    self.height = max(0, height)
  }

  public init(points: CGSize, scale: CGFloat) {
    self.init(width: Int((points.width * scale).rounded(.up)), height: Int((points.height * scale).rounded(.up)))
  }
}

public struct PhotoInfo: Codable, Equatable, FetchableRecord, Hashable, PersistableRecord, Sendable, Identifiable {
  public var id: Int64 { photo.id ?? photo.photoId }
  public var photo: Photo
  public var sizes: [PhotoSize]
  /// The box the photo is drawn in, when a smaller server size can fill it. Not stored. Nil means
  /// the full photo (the viewer, saving, sharing, uploads): every size helper then resolves to
  /// `bestPhotoSize()` as before.
  public var displayBox: PhotoPixelBox? = nil

  // coding keys
  public enum CodingKeys: String, CodingKey {
    case photo
    case sizes
  }

  public init(photo: Photo, sizes: [PhotoSize] = []) {
    self.photo = photo
    self.sizes = sizes
  }

  /// This photo drawn in `box`; the size helpers below then pick the size that fills it.
  public func displayed(in box: PhotoPixelBox?) -> PhotoInfo {
    var copy = self
    copy.displayBox = box
    return copy
  }

  /// A size this much smaller than the box still fills it; views reuse an image within it too.
  public static let displayUpscaleTolerance: Double = 1.08

  /// The size to show for `displayBox`: the smallest local file that fills it (the sender's own
  /// file, or a size already downloaded), else the smallest server size that fills it, else the
  /// largest size. Without a box, `bestPhotoSize()`.
  public func displayPhotoSize() -> PhotoSize? {
    guard let box = displayBox, box.width > 0, box.height > 0 else { return bestPhotoSize() }
    let best = bestPhotoSize()
    let regular = sizes.filter { $0.type != "s" && photoAvailabilityPriority($0) > 0 }
    func fills(_ size: PhotoSize) -> Bool {
      guard let width = size.width, let height = size.height, width > 0, height > 0 else {
        // An unmeasured size fills only as the largest one.
        return size.type == best?.type
      }
      return Double(width) * Self.displayUpscaleTolerance >= Double(box.width)
        && Double(height) * Self.displayUpscaleTolerance >= Double(box.height)
    }
    func area(_ size: PhotoSize) -> Int { max((size.width ?? 0) * (size.height ?? 0), 0) }
    let filling = regular.filter(fills)
    if let local = filling.filter({ $0.localPath?.isEmpty == false }).min(by: { area($0) < area($1) }) {
      return local
    }
    // Downloading needs a server identity or a link; the largest size stays the fallback.
    if let remote = filling.filter({ $0.cdnUrl?.isEmpty == false || $0.fileUniqueId?.isEmpty == false })
      .min(by: { area($0) < area($1) })
    {
      return remote
    }
    return best
  }

  // helpers
  public func bestPhotoSize() -> PhotoSize? {
    let nonStrippedSizes = sizes.filter { $0.type != "s" }

    guard nonStrippedSizes.isEmpty == false else {
      return sizes.first { $0.type == "s" } ?? sizes.first
    }

    return nonStrippedSizes.max { lhs, rhs in
      // A metadata-only larger size cannot be loaded by the image view or
      // FileCache. Prefer a regular representation with a source, then retain
      // the existing quality ordering (remote originals still beat cached thumbs).
      let lhsHasSource = photoAvailabilityPriority(lhs) > 0
      let rhsHasSource = photoAvailabilityPriority(rhs) > 0
      if lhsHasSource != rhsHasSource { return !lhsHasSource }

      let lhsTypePriority = photoTypePriority(lhs.type)
      let rhsTypePriority = photoTypePriority(rhs.type)
      if lhsTypePriority != rhsTypePriority {
        return lhsTypePriority < rhsTypePriority
      }

      let lhsArea = max((lhs.width ?? 0) * (lhs.height ?? 0), 0)
      let rhsArea = max((rhs.width ?? 0) * (rhs.height ?? 0), 0)
      if lhsArea != rhsArea {
        return lhsArea < rhsArea
      }

      let lhsSize = lhs.size ?? 0
      let rhsSize = rhs.size ?? 0
      if lhsSize != rhsSize {
        return lhsSize < rhsSize
      }

      let lhsAvailability = photoAvailabilityPriority(lhs)
      let rhsAvailability = photoAvailabilityPriority(rhs)
      return lhsAvailability < rhsAvailability
    }
  }

  /// Existing regular representations ordered for local display fallback.
  /// The primary server representation remains `bestPhotoSize()`; this list is
  /// only for choosing among files that are already materialized on the client.
  public func localPhotoSizeCandidates() -> [PhotoSize] {
    var candidates: [PhotoSize] = []
    if let best = displayPhotoSize(), best.localPath?.isEmpty == false {
      candidates.append(best)
    }

    let fallbacks = sizes
      .filter { $0.type != "s" && $0.localPath?.isEmpty == false }
      .sorted { lhs, rhs in
        let lhsArea = max((lhs.width ?? 0) * (lhs.height ?? 0), 0)
        let rhsArea = max((rhs.width ?? 0) * (rhs.height ?? 0), 0)
        if lhsArea != rhsArea { return lhsArea > rhsArea }
        return (lhs.size ?? 0) > (rhs.size ?? 0)
      }

    for size in fallbacks {
      guard let localPath = size.localPath,
            !candidates.contains(where: { $0.localPath == localPath })
      else { continue }
      candidates.append(size)
    }
    return candidates
  }

  public func downloadSourceKey() -> PhotoDownloadSourceKey? {
    guard let size = displayPhotoSize(), let cdnURL = size.cdnUrl, !cdnURL.isEmpty else { return nil }
    return PhotoDownloadSourceKey(
      photoID: photo.photoId,
      sizeType: size.type,
      format: photo.format,
      cdnURL: cdnURL
    )
  }

  /// Whether this photo has a regular representation that the shared photo view can load.
  /// Stripped `s` bytes are only a progressive placeholder and must not reserve media layout alone.
  public var hasDisplayablePreview: Bool {
    sizes.contains { size in
      guard size.type != "s" else { return false }
      return size.localPath?.isEmpty == false || size.cdnUrl?.isEmpty == false
    }
  }

  private func photoAvailabilityPriority(_ size: PhotoSize) -> Int {
    if size.localPath?.isEmpty == false {
      return 2
    }
    if size.cdnUrl?.isEmpty == false {
      return 1
    }
    return 0
  }

  private func photoTypePriority(_ type: String) -> Int {
    switch type {
    case "f":
      return 5
    case "e":
      return 4
    case "d":
      return 3
    case "c":
      return 2
    case "b":
      return 1
    default:
      return 0
    }
  }
}

public struct PhotoDownloadSourceKey: Equatable, Hashable, Sendable {
  public let photoID: Int64
  public let sizeType: String
  public let format: ImageFormat
  public let cdnURL: String

  public init(photoID: Int64, sizeType: String, format: ImageFormat, cdnURL: String) {
    self.photoID = photoID
    self.sizeType = sizeType
    self.format = format
    self.cdnURL = cdnURL
  }
}

public struct VideoInfo: Codable, Equatable, FetchableRecord, Hashable, PersistableRecord, Sendable, Identifiable {
  public var id: Int64 { video.id ?? video.videoId }
  public var video: Video
  public var thumbnail: PhotoInfo?

  // coding keys
  public enum CodingKeys: String, CodingKey {
    case video
    case thumbnail
  }

  public init(video: Video, photoInfo: PhotoInfo? = nil) {
    self.video = video
    thumbnail = photoInfo
  }
}

public struct DocumentInfo: Codable, Equatable, Hashable, FetchableRecord, PersistableRecord, Sendable, Identifiable {
  public var id: Int64 { document.id ?? document.documentId }
  public var document: Document
  public var thumbnail: PhotoInfo?

  // coding keys
  public enum CodingKeys: String, CodingKey {
    case document
    case thumbnail
  }

  public init(document: Document, photoInfo: PhotoInfo? = nil) {
    self.document = document
    thumbnail = photoInfo
  }
}

// MARK: - Local Creators

public extension Photo {
  static func createLocalPhoto(
    _ db: Database,
    format: ImageFormat = .jpeg,
    transparent: Bool? = nil,
    localPath: String? = nil,
    fileSize: Int? = nil,
    width: Int? = nil,
    height: Int? = nil
  ) throws -> PhotoInfo {
    // Create a temporary negative ID to avoid conflicts with server IDs
    let tempId = makeTemporaryLocalMediaID()

    // Create and save the photo
    var photo_ = Photo(
      photoId: tempId,
      date: Date(),
      format: format,
      transparent: transparent
    )
    let photo = try photo_.insertAndFetch(db)

    // If we have dimensions, create a photoSize

    let photoSize_ = PhotoSize(
      photoId: photo.id!,
      type: "f",
      width: width ?? 0,
      height: height ?? 0,
      size: fileSize,
      bytes: nil,
      cdnUrl: nil,
      localPath: localPath
    )
    let photoSize = try photoSize_.insertAndFetch(db)

    return PhotoInfo(photo: photo, sizes: [photoSize])
  }
}

extension Document {
  /// Creates a local document with a temporary ID
  /// - Parameters:
  ///   - fileName: Document file name
  ///   - mimeType: Document MIME type
  ///   - size: File size in bytes
  ///   - thumbnail: Optional thumbnail photo
  /// - Returns: The created document
  static func createLocalDocument(
    _ db: Database,
    fileName: String? = nil,
    mimeType: String? = nil,
    size: Int? = nil,
    localPath: String? = nil,
    thumbnail: PhotoInfo? = nil
  ) throws -> DocumentInfo {
    // Create a temporary negative ID
    let tempId = makeTemporaryLocalMediaID()

    // Create and save the document
    let document_ = Document(
      documentId: tempId,
      date: Date(),
      fileName: fileName,
      mimeType: mimeType,
      size: size,
      cdnUrl: nil,
      localPath: localPath,
      thumbnailPhotoId: thumbnail?.photo.id
    )
    let document = try document_.saveAndFetch(db)

    return DocumentInfo(document: document, photoInfo: thumbnail)
  }
}

// MARK: - Update from protocol

public extension Document {
  // Add this method to update from protocol while preserving local path
  static func updateFromProtocol(
    _ db: Database,
    protoDocument: InlineProtocol.Document,
    thumbnailPhotoId: Int64?
  ) throws -> Document {
    // Try to find existing document
    if let existingDocument = try Document.filter(Column("documentId") == protoDocument.id).fetchOne(db) {
      // Create updated document with preserved local path
      let updatedDocument = Document(
        id: existingDocument.id,
        documentId: protoDocument.id,
        date: Date(timeIntervalSince1970: TimeInterval(protoDocument.date)),
        fileName: protoDocument.fileName,
        mimeType: protoDocument.mimeType,
        size: protoDocument.size > 0 ? Int(protoDocument.size) : nil,
        cdnUrl: protoDocument.hasCdnURL ? protoDocument.cdnURL : nil,
        localPath: existingDocument.localPath, // Preserve local path
        thumbnailPhotoId: thumbnailPhotoId ?? existingDocument.thumbnailPhotoId
      )
      Log.shared.debug("Updating document with ID \(protoDocument.id) \(protoDocument.fileName) \(updatedDocument)")

      try updatedDocument.update(db)
      return updatedDocument
    } else {
      // Create new document if it doesn't exist
      let newDocument = Document(
        documentId: protoDocument.id,
        date: Date(timeIntervalSince1970: TimeInterval(protoDocument.date)),
        fileName: protoDocument.fileName,
        mimeType: protoDocument.mimeType,
        size: protoDocument.size > 0 ? Int(protoDocument.size) : nil,
        cdnUrl: protoDocument.hasCdnURL ? protoDocument.cdnURL : nil,
        localPath: nil,
        thumbnailPhotoId: thumbnailPhotoId
      )

      let document = try newDocument.saveAndFetch(db)
      return document
    }
  }
}

public extension Video {
  // Add this method to update from protocol while preserving local path
  static func updateFromProtocol(
    _ db: Database,
    protoVideo: InlineProtocol.Video,
    thumbnailPhotoId: Int64?
  ) throws -> Video {
    // Try to find existing video
    if let existingVideo = try Video.filter(Column("videoId") == protoVideo.id).fetchOne(db) {
      // Create updated video with preserved local path
      let updatedVideo = Video(
        id: existingVideo.id,
        videoId: protoVideo.id,
        date: Date(timeIntervalSince1970: TimeInterval(protoVideo.date)),
        width: Int(protoVideo.w),
        height: Int(protoVideo.h),
        duration: Int(protoVideo.duration),
        size: protoVideo.size > 0 ? Int(protoVideo.size) : nil,
        thumbnailPhotoId: thumbnailPhotoId ?? existingVideo.thumbnailPhotoId,
        cdnUrl: protoVideo.hasCdnURL ? protoVideo.cdnURL : nil,
        localPath: existingVideo.localPath, // Preserve local path
        isAnimated: protoVideo.hasIsAnimated ? protoVideo.isAnimated : existingVideo.isAnimated,
        hasAudio: protoVideo.hasHasAudio_p ? protoVideo.hasAudio_p : existingVideo.hasAudio
      )

      try updatedVideo.update(db)
      return updatedVideo
    } else {
      // Create new video if it doesn't exist
      let newVideo = Video.from(proto: protoVideo, localPhotoId: thumbnailPhotoId)
      let video = try newVideo.saveAndFetch(db)
      return video
    }
  }
}

public extension Photo {
  // Add this method to update from protocol while preserving local paths in photo sizes
  static func updateFromProtocol(_ db: Database, protoPhoto: InlineProtocol.Photo) throws -> Photo {
    // Try to find existing photo
    if let existingPhoto = try Photo.filter(Column("photoId") == protoPhoto.id).fetchOne(db) {
      // Create updated photo
      let updatedPhoto = Photo(
        id: existingPhoto.id,
        photoId: protoPhoto.id,
        date: Date(timeIntervalSince1970: TimeInterval(protoPhoto.date)),
        format: protoPhoto.format.toImageFormat(),
        transparent: protoPhoto.hasTransparent ? protoPhoto.transparent : existingPhoto.transparent
      )

      // REPLACE would cascade-delete photoSize rows, including cached localPath values.
      try updatedPhoto.update(db)

      // Update photo sizes while preserving local paths
      for protoSize in protoPhoto.sizes {
        try PhotoSize.updateFromProtocol(db, protoSize: protoSize, photoId: updatedPhoto.id!)
      }

      return updatedPhoto
    } else {
      // Create new photo if it doesn't exist
      let newPhoto = Photo.from(proto: protoPhoto)
      let photo = try newPhoto.saveAndFetch(db)

      // Save all photo sizes
      for protoSize in protoPhoto.sizes {
        let photoSize = PhotoSize.from(proto: protoSize, photoId: photo.id!)
        try photoSize.save(db)
      }

      return photo
    }
  }
}

public extension PhotoSize {
  // Add this method to update from protocol while preserving local path
  static func updateFromProtocol(_ db: Database, protoSize: InlineProtocol.PhotoSize, photoId: Int64) throws {
    // Try to find existing photo size
    if let existingSize = try PhotoSize.filter(Column("photoId") == photoId)
      .filter(Column("type") == protoSize.type)
      .fetchOne(db) {
      // Create updated photo size with preserved local path
      let updatedSize = PhotoSize(
        id: existingSize.id,
        photoId: photoId,
        type: protoSize.type,
        width: Int(protoSize.w),
        height: Int(protoSize.h),
        size: Int(protoSize.size),
        bytes: protoSize.bytes.isEmpty ? nil : protoSize.bytes,
        cdnUrl: protoSize.hasCdnURL ? protoSize.cdnURL : nil,
        localPath: existingSize.localPath, // Preserve local path
        fileUniqueId: protoSize.hasFileUniqueID && !protoSize.fileUniqueID.isEmpty
          ? protoSize.fileUniqueID : existingSize.fileUniqueId
      )

      try updatedSize.update(db)
    } else {
      // Create new photo size if it doesn't exist
      let newSize = PhotoSize.from(proto: protoSize, photoId: photoId)
      try newSize.save(db) // Is saveAndInsert needed?
    }
  }
}
