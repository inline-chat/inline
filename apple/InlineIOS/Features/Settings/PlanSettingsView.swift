import Auth
import GRDB
import InlineKit
import InlineProtocol
import Logger
import RealtimeV2
import SwiftUI

/// Read-only plan status. Purchases and plan changes happen in the Mac app.
struct PlanSettingsView: View {
  @Environment(\.realtimeV2) private var realtimeV2
  @State private var model = PlanSettingsModel()

  var body: some View {
    List {
      if let billing = model.billing {
        Section {
          accountRows(billing.me)
        } header: {
          Text("Your Plan")
        } footer: {
          if !billing.me.isPro {
            Text("\(BillingFormat.personalPitch) Upgrade from Inline on your Mac.")
          }
        }
        if !billing.spaces.isEmpty {
          Section {
            ForEach(billing.spaces, id: \.spaceID) { account in
              VStack(alignment: .leading, spacing: 2) {
                Text(model.spaceNames[account.spaceID] ?? "Space")
                Text(status(account))
                  .font(.subheadline)
                  .foregroundStyle(.secondary)
                if account.hasWallet {
                  Text("Credit: \(BillingFormat.wallet(account.wallet))")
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
    .task { await model.load(realtimeV2) }
    .refreshable { await model.load(realtimeV2) }
  }

  @ViewBuilder
  private func accountRows(_ account: BillingAccount) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(account.isPro && account.hasSubscription ? BillingFormat.planName(account.subscription.plan) : "Free")
      if account.isPro, account.hasSubscription {
        Text(BillingFormat.status(account.subscription))
          .font(.subheadline)
          .foregroundStyle(BillingFormat.isPastDue(account.subscription) ? Color.red : Color.secondary)
      }
    }
    if account.hasWallet {
      LabeledContent("Credit", value: BillingFormat.wallet(account.wallet))
    }
  }

  private func status(_ account: BillingAccount) -> String {
    guard account.isPro, account.hasSubscription else { return "Free" }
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

  func load(_ realtime: RealtimeV2) async {
    do {
      let result = try await realtime.send(.getBilling())
      guard case let .getBilling(response) = result else { return }
      let ids = response.spaces.map(\.spaceID)
      let spaces = (try? await AppDatabase.shared.reader.read { db in try Space.fetchAll(db, ids: ids) }) ?? []
      spaceNames = Dictionary(uniqueKeysWithValues: spaces.map { ($0.id, $0.name) })
      billing = response
      failed = false
      BillingAvailability.shared.record(open: true)
      if let userID = Auth.shared.getCurrentUserId() {
        Self.cached = (userID, response, spaceNames)
      }
    } catch {
      log.error("Failed to load plan", error: error)
      if BillingError.reason(of: error) == "billing_unavailable" {
        BillingAvailability.shared.record(open: false)
      }
      if billing == nil { failed = true }
    }
  }
}
