import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
import ZIPFoundation

@testable import InlineKit

@Suite("Sticker files and links", .serialized)
struct StickerImportTests {
  private static func picture(_ type: UTType, side: Int = 8) throws -> Data {
    let context = try #require(CGContext(
      data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    let image = try #require(context.makeImage())
    let data = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    #expect(CGImageDestinationFinalize(destination))
    return data as Data
  }

  @Test func filesAreToldApartByWhatTheyHold() throws {
    // The name's extension is not trusted: Telegram Desktop saves some of these without one.
    let lottie = try #require(StickerImportFile(name: "wave", data: Data([0x1F, 0x8B, 8, 0])))
    #expect(lottie.format == .lottie)
    #expect(lottie.name == "wave.tgs")
    let video = try #require(StickerImportFile(name: "wave.bin", data: Data([0x1A, 0x45, 0xDF, 0xA3])))
    #expect(video.format == .webm)
    #expect(video.name == "wave.webm")
    let picture = try #require(StickerImportFile(name: "cat.webp", data: Self.picture(.png)))
    #expect(picture.format == .still)
    #expect(picture.name == "cat.png")
  }

  @Test func otherPicturesBecomePNG() throws {
    let file = try #require(StickerImportFile(name: "photo.tiff", data: Self.picture(.tiff)))
    #expect(file.name == "photo.png")
    #expect(file.data.starts(with: [0x89, 0x50, 0x4E, 0x47]))
  }

  @Test func whatIsNotAStickerIsRefused() {
    #expect(StickerImportFile(name: "notes.png", data: Data("hello".utf8)) == nil)
    #expect(StickerImportFile(name: "empty.webp", data: Data()) == nil)
    #expect(StickerImportFile(
      name: "huge.webm", data: Data([0x1A, 0x45, 0xDF, 0xA3]) + Data(count: StickerImportFile.maximumBytes)
    ) == nil)
  }

  @Test func anArchiveGivesItsStickersInOrderWithItsTitle() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).wastickers")
    defer { try? FileManager.default.removeItem(at: url) }
    let png = try Self.picture(.png)
    let archive = try Archive(url: url, accessMode: .create)
    for (name, data) in [
      ("10.png", png), ("2.png", png), ("tray.png", png), ("title.txt", Data("Office cats\n".utf8)),
      ("author.txt", Data("someone".utf8)), ("__MACOSX/2.png", png), ("broken.webp", Data("no".utf8)),
      ("2.png_thumb.jpg", png),
    ] {
      try archive.addEntry(with: name, type: .file, uncompressedSize: Int64(data.count)) { position, size in
        data.subdata(in: Int(position) ..< Int(position) + size)
      }
    }
    let result = await StickerImport.read([url])
    #expect(result.files.map(\.name) == ["2.png", "10.png"])
    #expect(result.title == "Office cats")
    #expect(result.skipped == 1)
  }

  @Test func onlyTelegramPackLinksAreTelegramPacks() {
    for link in [
      "https://t.me/addstickers/Animals", "t.me/addstickers/Animals_2", " https://telegram.me/addstickers/Animals/ ",
      "tg://addstickers?set=Animals", "HTTPS://T.ME/addstickers/Animals",
    ] {
      #expect(StickerLink.isTelegramPack(link), "\(link)")
    }
    for link in [
      "https://t.me/durov", "https://t.me/addemoji/Animals", "https://example.com/t.me/addstickers/Animals",
      "https://t.me.example.com/addstickers/Animals", "Animals", "https://t.me/addstickers/",
    ] {
      #expect(!StickerLink.isTelegramPack(link), "\(link)")
    }
  }

  @Test func aTappedTelegramPackLinkOpensTheImportPage() throws {
    let pack = try #require(URL(string: "https://t.me/addstickers/Animals"))
    #expect(!StickerLink.opensImport(pack), "stickers are off")
    UserDefaults.standard.set(true, forKey: ExperimentalFeatureFlags.stickersKey)
    defer { UserDefaults.standard.removeObject(forKey: ExperimentalFeatureFlags.stickersKey) }
    #expect(StickerLink.opensImport(pack))
    #expect(StickerLink.opensImport(try #require(URL(string: "tg://addstickers?set=Animals"))))
    #expect(!StickerLink.opensImport(try #require(URL(string: "https://t.me/durov"))))
    #expect(StickerLink.telegramPage(" tg://addstickers?set=Animals ") == pack)
    #expect(StickerLink.telegramPage("t.me/addstickers/Animals/") == pack)
  }

  @Test func packLinksOpenThePack() throws {
    let web = try #require(StickerLink.url(slug: "a-Zk_9x2LmQp"))
    #expect(InlineDeepLink(universalLink: web) == nil, "stickers are off")
    #expect(InlineDeepLink(url: try #require(URL(string: "in://stickers/a-Zk_9x2LmQp"))) == nil, "stickers are off")
    UserDefaults.standard.set(true, forKey: ExperimentalFeatureFlags.stickersKey)
    defer { UserDefaults.standard.removeObject(forKey: ExperimentalFeatureFlags.stickersKey) }
    #expect(InlineDeepLink(universalLink: web) == .stickerPack(slug: "a-Zk_9x2LmQp"))
    #expect(InlineDeepLink.stickerPack(slug: "a-Zk_9x2LmQp").webURL == web)
    #expect(InlineDeepLink.stickerPack(slug: "a-Zk_9x2LmQp").url(scheme: "in")?.absoluteString == "in://stickers/a-Zk_9x2LmQp")
    #expect(InlineDeepLink(url: try #require(URL(string: "in://stickers/a-Zk_9x2LmQp"))) == .stickerPack(slug: "a-Zk_9x2LmQp"))
    for link in ["https://inline.chat/stickers", "https://inline.chat/stickers/a%2Fb11", "https://inline.chat/stickers/abcd/x"] {
      #expect(InlineDeepLink(universalLink: try #require(URL(string: link))) == nil, "\(link)")
    }
  }
}
