import InlineKit
import InlineUI
import RealtimeV2
import SwiftUI

struct SpacePickerMenu: View {
  private enum PresentedSheet: String, Identifiable {
    case picker

    var id: String { rawValue }
  }

  @ObservedObject private var compactSpaceList: CompactSpaceList
  @ObservedObject private var realtimeState: RealtimeState

  var selectedSpaceId: Binding<Int64?>?
  var onSelectHome: (() -> Void)?
  var onSelectSpace: ((Space) -> Void)?
  let onCreateSpace: () -> Void
  var showsConnectionStateInTitle = true

  @State private var localSelectedSpaceId: Int64?
  @State private var presentedSheet: PresentedSheet?

  init(
    compactSpaceList: CompactSpaceList,
    realtimeState: RealtimeState,
    selectedSpaceId: Binding<Int64?>? = nil,
    onSelectHome: (() -> Void)? = nil,
    onSelectSpace: ((Space) -> Void)? = nil,
    onCreateSpace: @escaping () -> Void,
    showsConnectionStateInTitle: Bool = true
  ) {
    _compactSpaceList = ObservedObject(wrappedValue: compactSpaceList)
    _realtimeState = ObservedObject(wrappedValue: realtimeState)
    self.selectedSpaceId = selectedSpaceId
    self.onSelectHome = onSelectHome
    self.onSelectSpace = onSelectSpace
    self.onCreateSpace = onCreateSpace
    self.showsConnectionStateInTitle = showsConnectionStateInTitle
  }

  var body: some View {
    let selectedSpaceId = selectedSpaceId ?? $localSelectedSpaceId
    let activeSpace = selectedSpace(selectedSpaceId.wrappedValue)
    let visibleConnectionState = showsConnectionStateInTitle
      ? connectionStateForToolbar(activeSpace: activeSpace)
      : nil
    let title = visibleConnectionState?.title
      ?? activeSpace?.displayName
      ?? (onSelectHome != nil ? "Home" : "Spaces")
    let selection = Binding<Int64?>(
      get: { selectedSpaceId.wrappedValue },
      set: { newSpaceId in
        selectedSpaceId.wrappedValue = newSpaceId
        if let newSpaceId,
           let space = compactSpaceList.spaces.first(where: { $0.id == newSpaceId }) {
          onSelectSpace?(space)
        } else {
          onSelectHome?()
        }
      }
    )

    Menu {
      Picker("Space", selection: selection) {
        if onSelectHome != nil {
          Text("Home")
            .tag(nil as Int64?)
        }

        ForEach(compactSpaceList.spaces) { space in
          Text(space.displayName)
            .tag(space.id as Int64?)
        }
      }
      .labelsHidden()

      Divider()

      Button {
        onCreateSpace()
      } label: {
        Text("Create Space")
      }
    } label: {
      HStack(spacing: 4) {
        Text(title)
          .font(activeSpace == nil ? .title.weight(.bold) : .headline)
          .foregroundStyle(.primary)
          .lineLimit(1)
          .truncationMode(.tail)
          .allowsTightening(true)

        Image(systemName: "chevron.down")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(.tertiary)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .tint(.primary)
    .accessibilityLabel(title)
  }

  private func selectedSpace(_ selectedSpaceId: Int64?) -> Space? {
    if let selectedSpaceId {
      return compactSpaceList.spaces.first(where: { $0.id == selectedSpaceId })
    }

    if onSelectHome == nil {
      return compactSpaceList.spaces.first
    }

    return nil
  }

  private func connectionStateForToolbar(activeSpace _: Space?) -> RealtimeConnectionState? {
    realtimeState.displayedConnectionState
  }
}
