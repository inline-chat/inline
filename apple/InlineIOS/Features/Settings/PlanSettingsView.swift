import Auth
import GRDB
import GRDBQuery
import InlineKit
import InlineProtocol
import InlineUI
import Logger
import RealtimeV2
import SwiftUI

/// Read-only plan status. Purchases and plan changes happen in the Mac app.
struct PlanSettingsView: View {
  @Environment(\.realtimeV2) private var realtimeV2
  @Query(CurrentUser()) private var currentUser: UserInfo?
  @Environment(\.scenePhase) private var scenePhase
  @State private var model = PlanSettingsModel()

  var body: some View {
    List {
      if let billing = model.billing {
        Section {
          accountRows(billing.me)
        } header: {
          Text("Personal Plan")
        }
        if !billing.visibleSpaceAccounts.isEmpty {
          Section {
            ForEach(billing.visibleSpaceAccounts, id: \.spaceID) { account in
              VStack(alignment: .leading, spacing: 2) {
                Text(model.spaceNames[account.spaceID] ?? String(localized: "Space"))
                Text(status(account))
                  .font(.subheadline)
                  .foregroundStyle(account.hasSubscription && BillingFormat.isPastDue(account.subscription) ? Color.red : Color.secondary)
                if let payment = BillingFormat.creditPayment(account) {
                  Text(payment)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                }
                if account.hasWallet {
                  Text("Credit: \(BillingFormat.credit(account))")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                }
              }
            }
          } header: {
            Text("Space Plans")
          } footer: {
            Text(BillingFormat.spacePitch)
          }
        }
      } else if model.failed {
        Section {
          Text("Your plan couldn't be loaded. Check your connection and try again.")
            .foregroundStyle(.secondary)
          Button("Try Again") { Task { await model.load(realtimeV2) } }
        }
      } else {
        Section {
          HStack(spacing: 8) {
            ProgressView()
            Text("Loading your plan…").foregroundStyle(.secondary)
          }
        }
      }
    }
    .navigationTitle("Plan")
    .navigationBarTitleDisplayMode(.inline)
    .task(id: currentUser?.user.badge) { await model.load(realtimeV2) }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { Task { await model.load(realtimeV2) } }
    }
    .refreshable { await model.load(realtimeV2) }
  }

  @ViewBuilder
  private func accountRows(_ account: BillingAccount) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 5) {
        Text(BillingFormat.showsPlan(account) ? BillingFormat.planName(account.subscription.plan) : String(localized: "Free"))
        if account.isPro, let badge = UserBadgeKind(rawValue: account.subscription.plan) {
          UserBadgeView(badge, size: 16)
        }
      }
      if BillingFormat.showsPlan(account) {
        Text(BillingFormat.status(account.subscription))
          .font(.subheadline)
          .foregroundStyle(BillingFormat.isPastDue(account.subscription) ? Color.red : Color.secondary)
      }
      if let payment = BillingFormat.creditPayment(account) {
        Text(payment)
          .font(.subheadline)
          .foregroundStyle(.secondary)
      }
    }
    if account.hasWallet {
      LabeledContent("Credit", value: BillingFormat.credit(account))
    }
  }

  private func status(_ account: BillingAccount) -> String {
    guard BillingFormat.showsPlan(account) else { return String(localized: "Free") }
    return BillingFormat.summary(account.subscription)
  }
}

@MainActor
@Observable
final class PlanSettingsModel {
  /// Last result for this run and the account it belongs to, so reopening the pane draws on the
  /// first frame without ever showing another account's plan after a switch.
  private static var cached: (userID: Int64, billing: GetBillingResult, spaceNames: [Int64: String])?
  private static var cachedForCurrentUser: (billing: GetBillingResult, spaceNames: [Int64: String])? {
    guard let cached, cached.userID == Auth.shared.getCurrentUserId() else { return nil }
    return (cached.billing, cached.spaceNames)
  }

  private let log = Log.scoped("PlanSettings")
  private(set) var billing: GetBillingResult? = PlanSettingsModel.cachedForCurrentUser?.billing
  private(set) var spaceNames: [Int64: String] = PlanSettingsModel.cachedForCurrentUser?.spaceNames ?? [:]
  private(set) var failed = false

  @ObservationIgnored private var loadSequence = 0
  private let ownerID = Auth.shared.getCurrentUserId()

  func load(_ realtime: RealtimeV2) async {
    guard let userID = ownerID, userID == Auth.shared.getCurrentUserId() else { return }
    loadSequence += 1
    let sequence = loadSequence
    do {
      let result = try await realtime.send(.getBilling())
      guard case let .getBilling(response) = result else { return }
      let ids = response.spaces.map(\.spaceID)
      let spaces = (try? await AppDatabase.shared.reader.read { db in try Space.fetchAll(db, ids: ids) }) ?? []
      guard sequence == loadSequence, userID == Auth.shared.getCurrentUserId() else { return }
      spaceNames = Dictionary(uniqueKeysWithValues: spaces.map { ($0.id, $0.name) })
      billing = response
      failed = false
      BillingAvailability.shared.record(open: true, userID: userID)
      Self.cached = (userID, response, spaceNames)
    } catch {
      guard sequence == loadSequence, userID == Auth.shared.getCurrentUserId() else { return }
      log.error("Failed to load plan", error: error)
      if BillingError.reason(of: error) == "billing_unavailable" {
        Self.cached = nil
        billing = nil
        BillingAvailability.shared.record(open: false, userID: userID)
      }
      if billing == nil { failed = true }
    }
  }
}
