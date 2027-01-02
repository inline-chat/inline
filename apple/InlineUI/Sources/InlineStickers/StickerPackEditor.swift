import InlineKit
import InlineProtocol
import SwiftUI
import UniformTypeIdentifiers

#if os(iOS)
import PhotosUI
#endif

/// Makes a pack from files, or changes one the user made.
struct StickerPackEditor: View {
  let packID: Int64?
  let done: (Int64) -> Void
  let cancel: () -> Void

  private struct Item: Identifiable {
    enum Source { case sticker(InlineProtocol.Sticker), file(StickerImportFile) }

    let id: String
    let source: Source
    var emojis: String

    init(_ sticker: InlineProtocol.Sticker) {
      id = "\(sticker.id)"
      source = .sticker(sticker)
      emojis = sticker.emojis.joined()
    }

    init(_ file: StickerImportFile) {
      id = file.id.uuidString
      source = .file(file)
      emojis = ""
    }

    var file: StickerImportFile? { if case let .file(file) = source { file } else { nil } }
  }

  @State private var title = ""
  @State private var items: [Item] = []
  /// A new pack has nothing to load.
  @State private var isReady: Bool
  @State private var loadError: String?
  @State private var hasRights = false
  @State private var isChoosingFiles = false
  /// Files uploaded so far. Saving again after a lost answer names the same ones, or they'd be there twice.
  @State private var documents: [StickerImportFile.ID: Int64] = [:]
  @State private var skipped = 0
  @State private var request = StickerRequest()
  /// One per editor, so saving again after a lost answer doesn't make a second pack.
  @State private var randomID = Int64.random(in: 1 ... .max)
  #if os(iOS)
  @State private var photos: [PhotosPickerItem] = []
  #endif

  init(packID: Int64?, done: @escaping (Int64) -> Void, cancel: @escaping () -> Void) {
    self.packID = packID
    self.done = done
    self.cancel = cancel
    _isReady = State(initialValue: packID == nil)
  }

  private var newFiles: [StickerImportFile] { items.compactMap(\.file) }
  private var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }

  private var progress: Double? {
    guard request.isRunning, !newFiles.isEmpty else { return nil }
    return Double(newFiles.count { documents[$0.id] != nil }) / Double(newFiles.count)
  }

  private var canSave: Bool {
    isReady && !request.isRunning && !trimmedTitle.isEmpty && trimmedTitle.count <= 64 && !items.isEmpty
      && items.allSatisfy { !$0.emojis.isEmpty } && (newFiles.isEmpty || hasRights)
  }

  var body: some View {
    StickerPageLayout(
      title: packID == nil ? String(localized: "New Pack") : String(localized: "Edit Pack"),
      action: StickerPageAction(
        title: "Save", isEnabled: canSave, isRunning: request.isRunning,
        progress: progress, perform: save
      ),
      cancel: cancel
    ) { page }
      .stickerRequest(request)
      .fileImporter(
        isPresented: $isChoosingFiles, allowedContentTypes: StickerImport.contentTypes, allowsMultipleSelection: true
      ) { if case let .success(urls) = $0 { add(urls) } }
      .dropDestination(for: URL.self) { urls, _ in
        guard isReady, !request.isRunning else { return false }
        add(urls.filter(\.isFileURL))
        return true
      }
      .task { await load() }
  }

  @ViewBuilder private var page: some View {
    if isReady {
      form
    } else if let loadError {
      StickerLoadFailure(message: loadError) { Task { await load() } }
    } else {
      ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private var form: some View {
    Form {
      Section {
        TextField("Name", text: $title)
      }
      Section {
        ForEach($items) { $item in row($item) }
          .onMove { items.move(fromOffsets: $0, toOffset: $1) }
          .onDelete { items.remove(atOffsets: $0) }
        addButtons
      } header: {
        Text(items.isEmpty ? "Stickers" : "\(items.count) of \(StickerImport.maximumFiles) Stickers")
      } footer: {
        if skipped > 0 {
          Text("\(skipped) files couldn’t be used. Stickers can be WebP, PNG, JPEG, GIF, TGS or WebM, up to 10 MB each.")
        } else {
          Text("Give each sticker the emoji it stands for. People find it by typing that emoji.")
        }
      }
      if !newFiles.isEmpty {
        Section { Toggle("I made these stickers, or I’m allowed to use them here", isOn: $hasRights) }
      }
    }
    .formStyle(.grouped)
    .disabled(request.isRunning)
  }

  @ViewBuilder private var addButtons: some View {
    if items.count < StickerImport.maximumFiles {
      #if os(iOS)
      PhotosPicker(selection: $photos, maxSelectionCount: 30, matching: .images) { Label("Add Photos", systemImage: "photo") }
        .onChange(of: photos) { _, chosen in
          guard !chosen.isEmpty else { return }
          photos = []
          Task {
            for item in chosen {
              if let data = try? await item.loadTransferable(type: Data.self),
                 let file = await StickerImport.read(name: "photo", data)
              {
                append([file])
              } else {
                skipped += 1
              }
            }
          }
        }
      #endif
      Button("Add Files", systemImage: "folder") { isChoosingFiles = true }
    }
  }

  private func row(_ item: Binding<Item>) -> some View {
    HStack(spacing: 12) {
      Group {
        switch item.wrappedValue.source {
        case let .sticker(sticker): StickerImage(sticker)
        case let .file(file): StickerImage(file)
        }
      }
      .frame(width: 52, height: 52)
      TextField("Emoji", text: item.emojis, prompt: Text(verbatim: "🙂"))
        .labelsHidden()
        .font(.title2)
        .onChange(of: item.wrappedValue.emojis) { _, text in
          // Only emoji, as they are typed or picked.
          let emojis = String(text.filter { $0.isEmoji }.prefix(20))
          if emojis != text { item.wrappedValue.emojis = emojis }
        }
      Button("Remove", systemImage: "minus.circle") {
        let id = item.wrappedValue.id
        items.removeAll { $0.id == id }
      }
      .labelStyle(.iconOnly)
      .buttonStyle(.borderless)
      .foregroundStyle(.secondary)
    }
  }

  private func load() async {
    guard !isReady, let packID else { return }
    loadError = nil
    do {
      let result = try await StickerLibraryStore.shared.pack(.packID(packID))
      title = result.pack.title
      items = result.stickers.map(Item.init)
      isReady = true
    } catch is CancellationError {} catch { loadError = error.localizedDescription }
  }

  private func add(_ urls: [URL]) {
    Task {
      let result = await StickerImport.read(urls)
      if title.isEmpty, let named = result.title { title = named }
      skipped += result.skipped
      append(result.files)
    }
  }

  private func append(_ files: [StickerImportFile]) {
    let room = max(0, StickerImport.maximumFiles - items.count)
    items += files.prefix(room).map(Item.init)
    skipped += max(0, files.count - room)
  }

  private func save() {
    // Files being read may still arrive while these are sent.
    let items = items
    let files = items.compactMap(\.file).filter { documents[$0.id] == nil }
    request.run {
      let store = StickerLibraryStore.shared
      try await store.upload(files) { documents[$0] = $1 }
      let pack = try await store.save(.with { input in
        if let packID { input.packID = packID } else { input.randomID = randomID }
        input.title = trimmedTitle
        input.rightsConfirmed = hasRights
        input.stickers = items.map { item in
          .with {
            switch item.source {
            case let .sticker(sticker):
              $0.stickerID = sticker.id
              $0.keywords = sticker.keywords
            case let .file(file): $0.documentID = documents[file.id] ?? 0
            }
            $0.emojis = item.emojis.map(String.init)
          }
        }
      })
      if request.isShown { done(pack.id) }
    }
  }
}
