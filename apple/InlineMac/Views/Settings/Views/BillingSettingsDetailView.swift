import AppKit
import Auth
import Combine
import GRDB
import InlineKit
import InlineProtocol
import InlineUI
import Logger
import RealtimeV2
import SwiftUI

/// Plan: the viewer's plan, the spaces they administer, and any credit.
/// Payment and card changes happen on Stripe's pages in the browser; while checkout is open
/// a sheet waits here and confirms the new plan as soon as the server applies it.
struct BillingSettingsDetailView: View {
  @Environment(\.realtimeV2) private var realtimeV2
  @State private var model = BillingSettingsModel()

  // The direct distribution uses Sparkle. Store builds only show status.
  private static var allowsCheckout: Bool {
    #if SPARKLE || DEBUG || DEBUG_BUILD
    true
    #else
    false
    #endif
  }

  var body: some View {
    Form {
      if let billing = model.billing {
        personalSection(billing)
        if !billing.visibleSpaceAccounts.isEmpty {
          spacesSection(billing)
        }
        if Self.allowsCheckout, !billing.plans.isEmpty {
          footerSection
        }
      } else if model.failed {
        Section {
          SettingsEmptyRow(
            "Plan Unavailable",
            description: "Check your connection and try again.",
            systemImage: "creditcard"
          )
          Button("Try Again") { Task { await model.load(realtimeV2) } }
        }
      } else {
        Section {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("Loading your plan…").foregroundStyle(.secondary)
          }
        }
      }
    }
    .settingsFormStyle()
    .task { await model.load(realtimeV2) }
    // Coming back from Stripe in the browser: pick up the new plan.
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      Task { await model.load(realtimeV2) }
    }
    .sheet(item: $model.checkout) { _ in
      // Read the observed value here so the same sheet follows phase changes.
      if let checkout = model.checkout {
        BillingCheckoutSheet(
          checkout: checkout,
          reopen: { model.reopenCheckout() },
          close: { model.endCheckout() }
        )
      }
    }
    .alert(
      model.error?.title ?? "",
      isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } }),
      presenting: model.error
    ) { _ in
      Button("OK", role: .cancel) {}
    } message: { error in
      Text(error.body)
    }
  }

  // MARK: Personal

  @ViewBuilder
  private func personalSection(_ billing: GetBillingResult) -> some View {
    let me = billing.me
    let offers = Self.allowsCheckout ? billing.plans.filter { !$0.forSpace } : []
    Section {
      if me.isPro, me.hasSubscription {
        planRow(me.subscription, spaceID: nil)
          .settingsSearchAnchor(.plan)
      } else {
        SettingsRowLabel("Free", dynamicDescription: offers.isEmpty ? "" : BillingFormat.personalPitch)
          .settingsSearchAnchor(.plan)
        ForEach(offers, id: \.code) { offer in
          offerRow(offer)
        }
      }
      if me.hasWallet {
        SettingsRowLabel("Credit", dynamicDescription: BillingFormat.wallet(me.wallet))
      }
    } header: {
      Text("Personal Plan")
    }
  }

  // MARK: Spaces

  @ViewBuilder
  private func spacesSection(_ billing: GetBillingResult) -> some View {
    let offers = Self.allowsCheckout ? billing.plans.filter(\.forSpace) : []
    Section {
      ForEach(billing.visibleSpaceAccounts, id: \.spaceID) { account in
        VStack(alignment: .leading, spacing: 4) {
          HStack(alignment: .firstTextBaseline) {
            Text(model.spaceName(account.spaceID))
              .font(.body.weight(.medium))
            Spacer()
            spaceAction(account, offers: offers)
          }
          Text(spaceStatus(account))
            .font(.callout)
            .foregroundStyle(account.hasSubscription && BillingFormat.isPastDue(account.subscription) ? Color.red : Color.secondary)
          if account.hasWallet {
            Text("Credit: \(BillingFormat.wallet(account.wallet))")
              .font(.callout)
              .foregroundStyle(.secondary)
          }
        }
        .padding(.vertical, 2)
      }
    } header: {
      Text("Space Plans")
    } footer: {
      Text(BillingFormat.spacePitch)
      if !offers.isEmpty {
        Text("Each person counts as one seat. Seat changes are prorated daily on your next invoice.")
      }
    }
  }

  @ViewBuilder
  private func spaceAction(_ account: BillingAccount, offers: [BillingPlanOffer]) -> some View {
    if account.isPro, account.hasSubscription {
      if Self.allowsCheckout, account.subscription.canManage {
        manageButton(spaceID: account.spaceID)
      }
    } else if !offers.isEmpty {
      Menu("Upgrade") {
        ForEach(offers, id: \.code) { offer in
          Button("\(BillingFormat.planName(offer.plan)) · \(BillingFormat.price(offer))") {
            Task { await model.startCheckout(offer, spaceID: account.spaceID, realtimeV2) }
          }
        }
      }
      .menuStyle(.borderlessButton)
      .fixedSize()
      .disabled(model.busy)
    }
  }

  private func spaceStatus(_ account: BillingAccount) -> String {
    guard account.isPro, account.hasSubscription else { return "Free" }
    return BillingFormat.summary(account.subscription)
  }

  // MARK: Rows

  private func planRow(_ sub: BillingSubscription, spaceID: Int64?) -> some View {
    HStack(alignment: .center) {
      if let badge = UserBadgeKind(rawValue: sub.plan) {
        UserBadgeView(badge, size: 22)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(BillingFormat.planName(sub.plan))
        Text(BillingFormat.status(sub))
          .font(.callout)
          .foregroundStyle(BillingFormat.isPastDue(sub) ? Color.red : Color.secondary)
      }
      Spacer()
      if Self.allowsCheckout, sub.canManage {
        manageButton(spaceID: spaceID)
      }
    }
  }

  private func offerRow(_ offer: BillingPlanOffer) -> some View {
    HStack(alignment: .center) {
      if let badge = UserBadgeKind(rawValue: offer.plan) {
        UserBadgeView(badge, size: 22)
      }
      SettingsRowLabel(
        LocalizedStringResource(stringLiteral: BillingFormat.planName(offer.plan)),
        dynamicDescription: BillingFormat.price(offer)
      )
      Spacer()
      Button("Continue…") {
        Task { await model.startCheckout(offer, spaceID: nil, realtimeV2) }
      }
      .accessibilityLabel("Continue with \(BillingFormat.planName(offer.plan))")
      .disabled(model.busy)
    }
  }

  private func manageButton(spaceID: Int64?) -> some View {
    Button("Manage Billing…") {
      Task { await model.manage(spaceID: spaceID, realtimeV2) }
    }
    .disabled(model.busy)
  }

  private var footerSection: some View {
    Section {
      Text(BillingFormat.paymentFooter)
        .font(.callout)
        .foregroundStyle(.secondary)
    }
  }
}

// MARK: - Checkout sheet

/// Stays up while the person pays in the browser, then confirms the plan in place.
private struct BillingCheckoutSheet: View {
  let checkout: BillingSettingsModel.Checkout
  let reopen: () -> Void
  let close: () -> Void

  var body: some View {
    VStack(spacing: 14) {
      switch checkout.phase {
      case .waiting:
        ProgressView()
          .controlSize(.regular)
          .frame(height: 40)
        Text("Finish Checkout in Your Browser")
          .font(.title3.weight(.semibold))
        Text("\(checkout.planName) · \(BillingFormat.price(checkout.offer))")
          .font(.body.weight(.medium))
        Text("Your plan updates when payment is confirmed. You can close this window.")
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
        HStack {
          Button("Close", role: .cancel, action: close)
            .keyboardShortcut(.cancelAction)
          Button("Reopen Payment Page", action: reopen)
        }
        .padding(.top, 6)

      case .delayed:
        Image(systemName: "clock")
          .font(.largeTitle)
          .foregroundStyle(.secondary)
        Text("Still Waiting for Confirmation")
          .font(.title3.weight(.semibold))
        Text("If you’ve paid, don’t pay again. Check Plan later or contact Inline for help.")
          .multilineTextAlignment(.center)
          .foregroundStyle(.secondary)
        Button("Close", action: close)
          .keyboardShortcut(.defaultAction)

      case let .done(status):
        if let badge = UserBadgeKind(rawValue: checkout.offer.plan) {
          UserBadgeView(badge, size: 40)
        } else {
          Image(systemName: "checkmark.seal.fill")
            .font(.system(size: 36))
            .foregroundStyle(.green)
            .frame(height: 40)
        }
        Text(checkout.successTitle)
          .font(.title3.weight(.semibold))
        Text(status)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
        Button("Done", action: close)
          .keyboardShortcut(.defaultAction)
          .padding(.top, 6)
      }
    }
    .padding(24)
    .frame(width: 340)
  }
}

// MARK: - Model

@MainActor
@Observable
final class BillingSettingsModel {
  /// A checkout open in the browser, and whether the plan has landed yet.
  struct Checkout: Identifiable, Equatable {
    enum Phase: Equatable {
      case waiting
      case delayed
      case done(status: String)
    }

    let id = UUID()
    let offer: BillingPlanOffer
    var planName: String { BillingFormat.planName(offer.plan) }
    let spaceID: Int64?
    let spaceName: String?
    let url: URL
    var phase: Phase = .waiting

    var successTitle: String {
      if let spaceName { String(localized: "\(spaceName) Is on \(planName)") } else { String(localized: "You're on \(planName)") }
    }
  }

  /// Last result for this run and the account it belongs to, so reopening the pane draws on the
  /// first frame without ever showing another account's plan after a switch.
  private static var cached: (userID: Int64, billing: GetBillingResult, spaceNames: [Int64: String])?
  private static var cachedForCurrentUser: (billing: GetBillingResult, spaceNames: [Int64: String])? {
    guard let cached, cached.userID == Auth.shared.getCurrentUserId() else { return nil }
    return (cached.billing, cached.spaceNames)
  }

  /// How often to ask while checkout is open, in case the pushed update is missed.
  private static let pollInterval: Duration = .seconds(5)
  /// Stop polling after this; coming back to the app still reloads.
  private static let pollLimit: Duration = .seconds(30 * 60)

  private let log = Log.scoped("BillingSettings")
  private(set) var billing: GetBillingResult? = BillingSettingsModel.cachedForCurrentUser?.billing
  private(set) var spaceNames: [Int64: String] = BillingSettingsModel.cachedForCurrentUser?.spaceNames ?? [:]
  private(set) var failed = false
  private(set) var busy = false
  var error: BillingError.Message?
  var checkout: Checkout? {
    didSet { if checkout?.id != oldValue?.id || checkout?.phase != .waiting { stopWatching() } }
  }

  @ObservationIgnored private var loadSequence = 0
  private let ownerID = Auth.shared.getCurrentUserId()
  @ObservationIgnored private var pushWatch: AnyCancellable?
  @ObservationIgnored private var pollTask: Task<Void, Never>?

  func spaceName(_ spaceID: Int64) -> String {
    spaceNames[spaceID] ?? "Space"
  }

  func load(_ realtime: RealtimeV2) async {
    guard let userID = ownerID, userID == Auth.shared.getCurrentUserId() else { return }
    loadSequence += 1
    let sequence = loadSequence
    do {
      let result = try await realtime.send(.getBilling())
      guard case let .getBilling(response) = result else { throw BillingSettingsError.invalidResponse }
      let ids = response.spaces.map(\.spaceID)
      let names = (try? await AppDatabase.shared.reader.read { db in
        try Space.fetchAll(db, ids: ids)
      }) ?? []
      guard sequence == loadSequence, userID == Auth.shared.getCurrentUserId() else { return }
      spaceNames = Dictionary(uniqueKeysWithValues: names.map { ($0.id, $0.name) })
      billing = response
      failed = false
      BillingAvailability.shared.record(open: true, userID: userID)
      Self.cached = (userID, response, spaceNames)
      confirmCheckoutIfLanded(response)
    } catch {
      guard sequence == loadSequence, userID == Auth.shared.getCurrentUserId() else { return }
      log.error("Failed to load billing", error: error)
      if BillingError.reason(of: error) == "billing_unavailable" {
        billing = nil
        Self.cached = nil
        endCheckout()
        BillingAvailability.shared.record(open: false, userID: userID)
      }
      if billing == nil { failed = true }
    }
  }

  // MARK: Checkout

  func startCheckout(_ offer: BillingPlanOffer, spaceID: Int64?, _ realtime: RealtimeV2) async {
    guard !busy, let ownerID, ownerID == Auth.shared.getCurrentUserId() else { return }
    busy = true
    defer { busy = false }
    do {
      let result = try await realtime.send(.createBillingCheckout(plan: offer.code, spaceID: spaceID))
      guard case let .createBillingCheckout(response) = result else { throw BillingSettingsError.invalidResponse }
      guard ownerID == Auth.shared.getCurrentUserId() else { return }
      let url = try Self.paymentURL(response.url)
      guard NSWorkspace.shared.open(url) else { throw BillingSettingsError.invalidResponse }
      checkout = Checkout(
        offer: offer,
        spaceID: spaceID,
        spaceName: spaceID.map(spaceName),
        url: url
      )
      watchForPlan(spaceID: spaceID, realtime)
    } catch {
      log.error("Failed to start checkout", error: error)
      self.error = BillingError.message(for: error, forSpace: spaceID != nil)
      await load(realtime)
    }
  }

  func reopenCheckout() {
    guard let checkout, ownerID == Auth.shared.getCurrentUserId() else { return }
    if !NSWorkspace.shared.open(checkout.url) {
      endCheckout()
      error = BillingError.message(for: BillingSettingsError.invalidResponse, forSpace: checkout.spaceID != nil)
    }
  }

  /// Closes the sheet. A payment finished later still applies; the pane picks it up on return.
  func endCheckout() {
    checkout = nil
  }

  private func confirmCheckoutIfLanded(_ response: GetBillingResult) {
    guard let current = checkout,
          let subscription = response.confirmedSubscription(for: current.offer, spaceID: current.spaceID)
    else { return }
    checkout?.phase = .done(status: BillingFormat.status(subscription))
  }

  /// Reloads when the server's push flips the plan locally (the user's badge or the space's
  /// Pro flag), and polls as a fallback in case that update is late or missed.
  private func watchForPlan(spaceID: Int64?, _ realtime: RealtimeV2) {
    stopWatching()
    let userID = Auth.shared.getCurrentUserId()
    pushWatch = ValueObservation
      .trackingConstantRegion { db -> Bool in
        if let spaceID {
          return try Space.fetchOne(db, id: spaceID)?.isPro ?? false
        }
        guard let userID else { return false }
        return try User.fetchOne(db, id: userID)?.badge != nil
      }
      .removeDuplicates()
      .publisher(in: AppDatabase.shared.dbWriter, scheduling: .immediate)
      .dropFirst()
      .sink(receiveCompletion: { _ in }, receiveValue: { [weak self] isPro in
        guard isPro, let self else { return }
        Task { await self.load(realtime) }
      })
    pollTask = Task { [weak self] in
      let clock = ContinuousClock()
      let deadline = clock.now + Self.pollLimit
      while clock.now < deadline {
        try? await Task.sleep(for: Self.pollInterval)
        guard !Task.isCancelled, let self, self.checkout?.phase == .waiting else { return }
        await self.load(realtime)
      }
      guard !Task.isCancelled, let self, self.checkout?.phase == .waiting else { return }
      self.checkout?.phase = .delayed
    }
  }

  private func stopWatching() {
    pushWatch?.cancel()
    pushWatch = nil
    pollTask?.cancel()
    pollTask = nil
  }

  // MARK: Manage

  func manage(spaceID: Int64?, _ realtime: RealtimeV2) async {
    guard !busy, let ownerID, ownerID == Auth.shared.getCurrentUserId() else { return }
    busy = true
    defer { busy = false }
    do {
      let result = try await realtime.send(.createBillingPortal(spaceID: spaceID))
      guard case let .createBillingPortal(response) = result else { throw BillingSettingsError.invalidResponse }
      guard ownerID == Auth.shared.getCurrentUserId() else { return }
      guard NSWorkspace.shared.open(try Self.paymentURL(response.url)) else { throw BillingSettingsError.invalidResponse }
    } catch {
      log.error("Failed to open billing portal", error: error)
      self.error = BillingError.message(for: error, forSpace: spaceID != nil)
    }
  }

  private static func paymentURL(_ string: String) throws -> URL {
    guard let url = URL(string: string), url.scheme == "https" else { throw BillingSettingsError.invalidResponse }
    return url
  }
}

private enum BillingSettingsError: Error {
  case invalidResponse
}
