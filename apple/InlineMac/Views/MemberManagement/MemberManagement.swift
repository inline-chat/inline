import AppKit
import Combine
import InlineKit
import InlineUI
import RealtimeV2
import SwiftUI

public struct MemberManagementView: View {
  @EnvironmentObject var nav: Nav
  @Environment(\.dependencies) private var dependencies

  @StateObject private var membersViewModel: SpaceFullMembersViewModel
  @StateObject private var membershipStatusViewModel: SpaceMembershipStatusViewModel
  @StateObject private var memberActionsViewModel: SpaceMemberActionsViewModel

  @Environment(\.realtimeV2) private var realtimeV2
  @State private var billing = BillingSettingsModel()
  @State private var errorMessage: String?
  @State private var accessPopoverMemberId: Int64?
  @State private var filterText: String = ""

  private let spaceId: Int64

  private var displayedMembers: [FullMemberItem] {
    filteredMembers.sorted { lhs, rhs in
      let lhsIsCurrent = lhs.userInfo.user.isCurrentUser()
      let rhsIsCurrent = rhs.userInfo.user.isCurrentUser()

      if lhsIsCurrent, !rhsIsCurrent { return true }
      if rhsIsCurrent, !lhsIsCurrent { return false }

      return lhs.member.date < rhs.member.date
    }
  }

  private var filteredMembers: [FullMemberItem] {
    let query = filterText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return membersViewModel.members }

    return membersViewModel.members.filter { member in
      let user = member.userInfo.user
      return contains(query, in: user.displayName)
        || contains(query, in: user.email)
        || contains(query, in: user.username)
    }
  }

  private var inlineStaffCount: Int {
    displayedMembers.count(where: { member in
      let user = member.userInfo.user
      return user.bot == false && user.email?.lowercased().hasSuffix("@inline.chat") == true
    })
  }

  private var botCount: Int {
    displayedMembers.count(where: { $0.userInfo.user.bot == true })
  }

  private var memberCountExcludingStaffAndBots: Int {
    max(0, displayedMembers.count - inlineStaffCount - botCount)
  }

  private static let joinedFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.dateStyle = .medium
    formatter.timeStyle = .none
    return formatter
  }()

  public init(spaceId: Int64) {
    self.spaceId = spaceId
    _membersViewModel = StateObject(wrappedValue: SpaceFullMembersViewModel(db: AppDatabase.shared, spaceId: spaceId))
    _membershipStatusViewModel = StateObject(
      wrappedValue: SpaceMembershipStatusViewModel(db: AppDatabase.shared, spaceId: spaceId)
    )
    _memberActionsViewModel = StateObject(wrappedValue: SpaceMemberActionsViewModel(spaceId: spaceId))
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      header
      if membershipStatusViewModel.canManageMembers, let account = billing.pendingSeats(in: spaceId) {
        PendingTeamSeatsRow(account: account)
      }
      if let errorMessage {
        Text(errorMessage)
          .foregroundStyle(.red)
          .font(.callout)
      }

      memberTable
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .padding(16)
    .navigationTitle("Manage Members")
    .task(id: membershipStatusViewModel.canManageMembers ? membersViewModel.members.map(SeatRosterChange.init) : nil) {
      guard membershipStatusViewModel.canManageMembers else { return }
      try? await Task.sleep(for: .milliseconds(200))
      guard !Task.isCancelled else { return }
      await billing.load(realtimeV2)
    }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      guard membershipStatusViewModel.canManageMembers, billing.pendingSeats(in: spaceId) != nil else { return }
      Task { await billing.load(realtimeV2) }
    }
    .task {
      await membershipStatusViewModel.refreshIfNeeded()
      await membersViewModel.refetchMembers()
    }
    .alert(
      "Error",
      isPresented: Binding(
        get: { errorMessage != nil },
        set: { presented in
          if presented == false {
            errorMessage = nil
          }
        }
      )
    ) {
      Button("OK", role: .cancel) {
        errorMessage = nil
      }
    } message: {
      if let errorMessage {
        Text(errorMessage)
      }
    }
  }

  private var header: some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 2) {
        Text("Members")
          .font(.title2)
          .fontWeight(.semibold)

        let spaceName = membersViewModel.space?.displayName ?? String(localized: "Space")
        let total = memberCountExcludingStaffAndBots
        let inlineCount = inlineStaffCount
        let members = inlineCount > 0
          ? String(localized: "\(total) members (and \(inlineCount) Inline staff)")
          : String(localized: "\(total) members")

        Text(verbatim: "\(spaceName) • \(members)")
          .foregroundStyle(.secondary)
          .font(.subheadline)
      }

      Spacer()

      HStack(spacing: 8) {
        TextField("Filter…", text: $filterText)
          .textFieldStyle(.roundedBorder)
          .frame(maxWidth: 180)

        Button {
          if let nav2 = dependencies?.nav2 {
            // Nav2's invite route depends on the active space tab.
            if nav2.activeSpaceId != spaceId,
              let spaceTabIndex = nav2.tabs.firstIndex(where: { tab in
                if case let .space(id: id, name: _) = tab { return id == spaceId }
                return false
              })
            {
              nav2.setActiveTab(index: spaceTabIndex)
            }

            nav2.navigate(to: .inviteToSpace)
          } else if let nav3 = dependencies?.nav3 {
            nav3.beginInvite(spaceId: spaceId)
          } else {
            nav.open(.inviteToSpace(spaceId: spaceId))
          }
        } label: {
          Label("Invite", systemImage: "person.badge.plus")
        }
      }
    }
  }

  @ViewBuilder
  private var memberTable: some View {
    if displayedMembers.isEmpty {
      VStack(spacing: 8) {
        if membersViewModel.isLoading {
          ProgressView()
          Text("Fetching members…")
            .foregroundStyle(.secondary)
        } else {
          Text("No members found")
            .foregroundStyle(.secondary)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
    } else {
      Table(displayedMembers) {
        TableColumn("Member") { member in
          memberIdentity(member)
        }
        .width(min: 100, ideal: 170)

        TableColumn("Joined") { member in
          Text(joinedDate(member))
            .foregroundStyle(.secondary)
        }
        .width(min: 80, ideal: 90, max: 120)

        TableColumn("Role") { member in
          HStack(spacing: 6) {
            Text(roleLabel(member))
              .fontWeight(.medium)
              .foregroundStyle(.secondary)

            if isRestricted(member) {
              restrictedInfoButton(for: member)
            }
          }
        }
        .width(min: 80, ideal: 80, max: 100)

        if membershipStatusViewModel.canManageMembers {
          TableColumn("Actions") { member in
            HStack {
              Spacer()
              if !member.userInfo.user.isCurrentUser() {
                actionMenu(for: member)
              }
            }
          }
          .width(min: 30, ideal: 40, max: 50)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .tableStyle(.inset(alternatesRowBackgrounds: false))
    }
  }

  private func memberIdentity(_ member: FullMemberItem) -> some View {
    HStack(spacing: 10) {
      UserAvatar(userInfo: member.userInfo, size: 32)

      VStack(alignment: .leading, spacing: 2) {
        let isCurrentUser = member.userInfo.user.isCurrentUser()
        HStack(spacing: 6) {
          Text(member.userInfo.user.displayName + (isCurrentUser ? " (You)" : ""))
            .font(.body)
            .lineLimit(1)
            .truncationMode(.tail)

          UserNameBadges(user: member.userInfo.user, spaceID: member.member.spaceId)

          if isInlineStaff(member.userInfo.user) {
            inlineStaffBadge
          }

          if member.userInfo.user.bot == true {
            botBadge
          }

          if member.userInfo.user.pendingSetup == true {
            pendingInviteBadge
          }
        }

        HStack(spacing: 6) {
          Text(contactDetail(for: member.userInfo.user))
            .foregroundStyle(.secondary)
            .font(.callout)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
    }
    .padding(.vertical, 4)
  }

  private func joinedDate(_ member: FullMemberItem) -> String {
    MemberManagementView.joinedFormatter.string(from: member.member.date)
  }

  private func roleLabel(_ member: FullMemberItem) -> String {
    switch member.member.role {
      case .owner: String(localized: "Owner")
      case .admin: String(localized: "Admin")
      case .member: String(localized: "Member")
    }
  }

  private func contactDetail(for user: User) -> String {
    if let email = user.email, !email.isEmpty {
      return email
    }

    if let phone = user.phoneNumber, !phone.isEmpty {
      return phone
    }

    if let username = user.username, !username.isEmpty {
      return username
    }

    return String(localized: "No contact info")
  }

  private func contains(_ query: String, in value: String?) -> Bool {
    guard let value else { return false }
    return value.lowercased().contains(query)
  }

  private var pendingInviteBadge: some View {
    Text("Invited")
      .font(.caption2)
      .fontWeight(.semibold)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(
        Capsule()
          .fill(Color.green.opacity(0.18))
      )
      .foregroundStyle(Color.green)
  }

  private var inlineStaffBadge: some View {
    Text("Inline Staff")
      .font(.caption2)
      .fontWeight(.semibold)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(
        Capsule()
          .fill(Color.blue.opacity(0.18))
      )
      .foregroundStyle(Color.blue)
  }

  private var botBadge: some View {
    Text("Bot")
      .font(.caption2)
      .fontWeight(.semibold)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(
        Capsule()
          .fill(Color.orange.opacity(0.18))
      )
      .foregroundStyle(Color.orange)
  }

  private func isInlineStaff(_ user: User) -> Bool {
    user.bot == false && user.email?.lowercased().hasSuffix("@inline.chat") == true
  }

  private func isRestricted(_ member: FullMemberItem) -> Bool {
    member.member.role == .member && member.member.canAccessPublicChats == false
  }

  private func restrictedInfoButton(for member: FullMemberItem) -> some View {
    Button {
      if accessPopoverMemberId == member.id {
        accessPopoverMemberId = nil
      } else {
        accessPopoverMemberId = member.id
      }
    } label: {
      Image(systemName: "exclamationmark.lock.fill")
        .foregroundStyle(.secondary)
    }
    .buttonStyle(.plain)
    .popover(
      isPresented: Binding(
        get: { accessPopoverMemberId == member.id },
        set: { open in
          accessPopoverMemberId = open ? member.id : nil
        }
      )
    ) {
      VStack(alignment: .leading, spacing: 8) {
        Text("Restricted access")
          .font(.headline)
        Text("This member can only see the private threads they are explicitly added to.")
          .lineLimit(3)
          .font(.callout)
          .foregroundStyle(.secondary)
      }
      .padding()
      .frame(width: 280)
    }
  }

  private func actionMenu(for member: FullMemberItem) -> some View {
    let userId = member.userInfo.user.id
    let isDeleting = memberActionsViewModel.isDeleting(userId: userId)
    let isUpdatingAccess = memberActionsViewModel.isUpdatingAccess(userId: userId)
    let isBusy = isDeleting || isUpdatingAccess

    return Menu {
      if canToggleGuest(member: member) {
        let makeGuest = member.member.canAccessPublicChats
        Button(
          makeGuest ? "Make Guest" : "Allow Public Threads",
          systemImage: makeGuest ? "lock.fill" : "lock.open"
        ) {
          Task {
            await toggleGuestAccess(member: member)
          }
        }
        .disabled(isUpdatingAccess)
      }

      Button("Delete", systemImage: "trash", role: .destructive) {
        Task {
          await confirmAndDelete(member: member)
        }
      }
      .disabled(!canDelete(member: member) || isBusy)
    } label: {
      if isBusy {
        ProgressView()
          .controlSize(.small)
      } else {
        Image(systemName: "ellipsis.circle")
      }
    }
    .menuStyle(.borderlessButton)
    .fixedSize()
  }

  private func canDelete(member: FullMemberItem) -> Bool {
    guard membershipStatusViewModel.canManageMembers else { return false }
    if member.member.role == .owner { return false }
    if member.userInfo.user.isCurrentUser() { return false }
    return true
  }

  private func canToggleGuest(member: FullMemberItem) -> Bool {
    guard membershipStatusViewModel.canManageMembers else { return false }
    if member.member.role != .member { return false }
    if member.userInfo.user.isCurrentUser() { return false }
    return true
  }

  private func toggleGuestAccess(member: FullMemberItem) async {
    guard canToggleGuest(member: member) else { return }

    let userId = member.userInfo.user.id
    let makeGuest = member.member.canAccessPublicChats
    let access: UpdateMemberAccessTransaction.Context.AccessRole = .member(canAccessPublicChats: !makeGuest)

    do {
      try await memberActionsViewModel.updateMemberAccess(userId: userId, access: access)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func confirmAndDelete(member: FullMemberItem) async {
    guard canDelete(member: member) else { return }

    enum RemovalAction {
      case cancel
      case remove
      case blockAndRemove
    }

    guard let spaceIsPublic = membersViewModel.space?.isPublic else {
      errorMessage = "Space details are still loading. Please try again."
      return
    }
    let action = await MainActor.run { () -> RemovalAction in
      let alert = NSAlert()
      alert.messageText = String(localized: "Remove \(member.userInfo.user.displayName)?")
      alert.informativeText = if spaceIsPublic {
        "They will lose access to this public space and won’t be able to rejoin from its public link."
      } else {
        "Remove lets them rejoin with an active invite link. Block and Remove prevents link re-entry."
      }
      alert.alertStyle = .warning
      let cancelButton = alert.addButton(withTitle: String(localized: "Cancel"))
      cancelButton.keyEquivalent = "\r"
      let removeButton = alert.addButton(withTitle: String(localized: "Remove"))
      removeButton.hasDestructiveAction = true
      removeButton.keyEquivalent = ""
      if !spaceIsPublic {
        let blockButton = alert.addButton(withTitle: String(localized: "Block and Remove"))
        blockButton.hasDestructiveAction = true
      }

      switch alert.runModal() {
      case .alertSecondButtonReturn: return .remove
      case .alertThirdButtonReturn: return .blockAndRemove
      default: return .cancel
      }
    }

    guard action != .cancel else { return }

    do {
      try await memberActionsViewModel.deleteMember(
        userId: member.userInfo.user.id,
        blockJoin: action == .blockAndRemove
      )
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}

#Preview {
  MemberManagementView(spaceId: 1)
    .previewsEnvironment(.empty)
}
