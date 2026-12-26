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
  fileprivate static var allowsCheckout: Bool {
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
      if BillingFormat.showsPlan(me) {
        planRow(me, spaceID: nil)
          .settingsSearchAnchor(.plan)
      } else {
        Group {
          if offers.isEmpty {
            SettingsRowLabel("Free")
          } else {
            SettingsRowLabel("Free", dynamicDescription: BillingFormat.personalPitch)
          }
        }
        .settingsSearchAnchor(.plan)
        ForEach(offers, id: \.code) { offer in
          offerRow(offer)
        }
      }
      if me.hasWallet {
        SettingsRowLabel("Credit", dynamicDescription: BillingFormat.credit(me))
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
          if let payment = BillingFormat.creditPayment(account) {
            Text(payment)
              .font(.callout)
              .foregroundStyle(.secondary)
          }
          if account.hasBillableMembers, account.hasSubscription,
             account.subscription.plan == "team", account.subscription.funding == "stripe" {
            if account.subscription.interval == "year" {
              Text(BillingFormat.seats(account))
                .font(.callout)
              if account.billableMembers < account.subscription.seats, !account.hasSeatReview {
                Text(account.billableMembers == 0
                  ? "There are no billable members. You keep your paid seats until the end of the term."
                  : "You can reuse unassigned seats. Removing members doesn’t reduce the paid seat count during the year.")
                  .font(.callout)
                  .foregroundStyle(.secondary)
              }
            } else {
              Text("\(account.billableMembers) billable members · Monthly changes are prorated on your next invoice.")
                .font(.callout)
                .foregroundStyle(.secondary)
            }
          }
          if account.hasSeatReview {
            seatReview(account)
          }
          if model.shouldCheckRenewalCard(account) {
            Text("Seats paid. Check the card for future renewals in Manage Billing. Paying an invoice may leave the old card on your plan.")
              .font(.callout)
              .foregroundStyle(.secondary)
          }
          if account.hasWallet {
            Text("Credit: \(BillingFormat.credit(account))")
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
        Text("On annual Team plans, invite people now and review extra seats together. Stripe shows the final amount before you pay.")
      }
    }
  }

  @ViewBuilder
  private func seatReview(_ account: BillingAccount) -> some View {
    let review = account.seatReview
    VStack(alignment: .leading, spacing: 5) {
      Text(BillingFormat.reviewDetails(
        review, paid: account.subscription.seats, canPay: Self.allowsCheckout && account.subscription.canManage
      ))
        .foregroundStyle(review.status == "payment_needed" || review.status == "overdue" ? Color.orange : Color.secondary)
      if let access = BillingFormat.temporaryAccess(account) {
        Text(access)
          .foregroundStyle(.secondary)
      }
      if let change = BillingFormat.rosterChange(account) {
        Text(change)
          .foregroundStyle(review.targetSeats > account.billableMembers ? Color.orange : Color.secondary)
      }
      if !["blocked", "processing", "reconcile"].contains(review.status),
         review.status != "review" || account.billableMembers >= review.targetSeats {
        Text(BillingFormat.renewalAfterReview(review))
          .foregroundStyle(.secondary)
      }
      if Self.allowsCheckout, account.subscription.canManage, review.hasReviewKey {
        Button(BillingFormat.reviewAction(review)) {
          Task { await model.manage(spaceID: account.spaceID, seatReviewKey: review.reviewKey, realtimeV2) }
        }
        .disabled(model.busy)
      } else if !account.subscription.canManage, !["blocked", "reconcile", "processing"].contains(review.status) {
        Text(model.payerDescription(review)).foregroundStyle(.secondary)
      }
    }
    .font(.callout)
    .fixedSize(horizontal: false, vertical: true)
    .padding(.vertical, 4)
  }

  @ViewBuilder
  private func spaceAction(_ account: BillingAccount, offers: [BillingPlanOffer]) -> some View {
    if BillingFormat.showsPlan(account) {
      if Self.allowsCheckout, account.subscription.canManage {
        manageButton(spaceID: account.spaceID)
      }
    } else if !offers.isEmpty, !account.hasBillableMembers || account.billableMembers > 0 {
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
    guard BillingFormat.showsPlan(account) else {
      return account.hasBillableMembers && account.billableMembers == 0 ? "Free · No billable members" : "Free"
    }
    return BillingFormat.summary(account.subscription)
  }

  // MARK: Rows

  private func planRow(_ account: BillingAccount, spaceID: Int64?) -> some View {
    let sub = account.subscription
    return HStack(alignment: .center) {
      if let badge = UserBadgeKind(rawValue: sub.plan) {
        UserBadgeView(badge, size: 22)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(BillingFormat.planName(sub.plan))
        Text(BillingFormat.status(sub))
          .font(.callout)
          .foregroundStyle(BillingFormat.isPastDue(sub) ? Color.red : Color.secondary)
        if let payment = BillingFormat.creditPayment(account) {
          Text(payment)
            .font(.callout)
            .foregroundStyle(.secondary)
        }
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

/// Changes that can affect billing, including completion of a pending signup.
struct SeatRosterChange: Equatable {
  let member: InlineKit.Member
  let pendingSetup: Bool
  let isBot: Bool

  init(_ item: FullMemberItem) {
    member = item.member
    pendingSetup = item.userInfo.user.pendingSetup == true
    isBot = item.userInfo.user.bot
  }
}

/// A read-only count next to member management. A roster update never opens a payment page.
struct PendingTeamSeatsRow: View {
  @Environment(\.dependencies) private var dependencies
  let account: BillingAccount

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: "person.2")
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text(BillingFormat.seats(account))
          .font(.body.weight(.medium))
        Text(BillingFormat.reviewDetails(
          account.seatReview, paid: account.subscription.seats,
          canPay: BillingSettingsDetailView.allowsCheckout && account.subscription.canManage
        ))
          .font(.callout)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if let dependencies {
        Button("View Space Plans…") {
          dependencies.appBridge.openSettings(dependencies: dependencies, selectedCategory: .billing)
        }
      }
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

  /// The member list, space settings and billing pane can stay open together.
  /// Share the latest successful snapshot, never a checkout URL or another user's data.
  fileprivate struct Snapshot {
    let userID: Int64
    let billing: GetBillingResult
    let spaceNames: [Int64: String]
    let payerNames: [Int64: String]
  }

  @MainActor @Observable
  fileprivate final class Cache {
    var snapshot: Snapshot?
    @ObservationIgnored var sequence = 0
    @ObservationIgnored var applied = 0
  }

  private static let cache = Cache()
  private var current: Snapshot? {
    guard let snapshot = Self.cache.snapshot, snapshot.userID == ownerID,
          ownerID == Auth.shared.getCurrentUserId() else { return nil }
    return snapshot
  }

  /// How often to ask while checkout is open, in case the pushed update is missed.
  private static let pollInterval: Duration = .seconds(5)
  /// Stop polling after this; coming back to the app still reloads.
  private static let pollLimit: Duration = .seconds(30 * 60)

  private let log = Log.scoped("BillingSettings")
  var billing: GetBillingResult? { current?.billing }
  private var retriedInvoices: [Int64: (target: Int32, term: Int64)] = [:]

  func shouldCheckRenewalCard(_ account: BillingAccount) -> Bool {
    guard let retry = retriedInvoices[account.spaceID], ownerID == Auth.shared.getCurrentUserId() else { return false }
    let sub = account.subscription
    return sub.canManage && !sub.cancelAtPeriodEnd && sub.status == "active"
      && sub.paidThrough == retry.term && sub.seats >= retry.target
  }

  private(set) var failed = false
  private(set) var busy = false
  var error: BillingError.Message?
  var checkout: Checkout? {
    didSet { if checkout?.id != oldValue?.id || checkout?.phase != .waiting { stopWatching() } }
  }

  private let ownerID = Auth.shared.getCurrentUserId()
  @ObservationIgnored private var pushWatch: AnyCancellable?
  @ObservationIgnored private var pollTask: Task<Void, Never>?

  func spaceName(_ spaceID: Int64) -> String {
    current?.spaceNames[spaceID] ?? "Space"
  }

  func pendingSeats(in spaceID: Int64) -> BillingAccount? {
    guard ownerID == Auth.shared.getCurrentUserId() else { return nil }
    return billing?.spaces.first { $0.spaceID == spaceID && $0.hasBillableMembers && $0.hasSeatReview }
  }

  func payerDescription(_ review: BillingSeatReview) -> String {
    if let name = current?.payerNames[review.payerUserID], !name.isEmpty {
      return "Only \(name) can approve this payment."
    }
    return "Only the plan’s payer can approve this payment."
  }

  func load(_ realtime: RealtimeV2) async {
    guard let userID = ownerID, userID == Auth.shared.getCurrentUserId() else { return }
    Self.cache.sequence += 1
    let sequence = Self.cache.sequence
    do {
      let result = try await realtime.send(.getBilling())
      guard case let .getBilling(response) = result else { throw BillingSettingsError.invalidResponse }
      let ids = response.spaces.map(\.spaceID)
      let payerIDs = Set(response.spaces.compactMap { $0.seatReview.hasPayerUserID ? $0.seatReview.payerUserID : nil })
      let (names, payers) = (try? await AppDatabase.shared.reader.read { db in
        (try InlineKit.Space.fetchAll(db, ids: ids), try InlineKit.User.fetchAll(db, ids: Array(payerIDs)))
      }) ?? ([], [])
      guard userID == Auth.shared.getCurrentUserId() else { return }
      if sequence > Self.cache.applied {
        Self.cache.applied = sequence
        Self.cache.snapshot = Snapshot(
          userID: userID, billing: response,
          spaceNames: Dictionary(uniqueKeysWithValues: names.map { ($0.id, $0.name) }),
          payerNames: Dictionary(uniqueKeysWithValues: payers.map { ($0.id, $0.displayName) })
        )
        BillingAvailability.shared.record(open: true, userID: userID)
      }
      failed = false
      if let billing { confirmCheckoutIfLanded(billing) }
    } catch {
      guard sequence > Self.cache.applied, userID == Auth.shared.getCurrentUserId(), !Task.isCancelled else { return }
      log.error("Failed to load billing", error: error)
      if BillingError.reason(of: error) == "billing_unavailable" {
        Self.cache.applied = sequence
        Self.cache.snapshot = nil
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

  func manage(spaceID: Int64?, seatReviewKey: String? = nil, _ realtime: RealtimeV2) async {
    guard !busy, let ownerID, ownerID == Auth.shared.getCurrentUserId() else { return }
    busy = true
    defer { busy = false }
    do {
      let result = try await realtime.send(.createBillingPortal(spaceID: spaceID, seatReviewKey: seatReviewKey))
      guard case let .createBillingPortal(response) = result else { throw BillingSettingsError.invalidResponse }
      guard ownerID == Auth.shared.getCurrentUserId() else { return }
      let url = try Self.paymentURL(response.url)
      if seatReviewKey != nil {
        guard let host = url.host, ["billing.stripe.com", "invoice.stripe.com", "pay.stripe.com"].contains(host),
              url.user == nil, url.password == nil, url.port == nil
        else { throw BillingSettingsError.invalidResponse }
      }
      guard NSWorkspace.shared.open(url) else { throw BillingSettingsError.invalidResponse }
      if let seatReviewKey, let spaceID {
        if let account = pendingSeats(in: spaceID), account.seatReview.status == "payment_needed",
           account.seatReview.reviewKey == seatReviewKey {
          retriedInvoices[spaceID] = (account.seatReview.targetSeats, account.subscription.paidThrough)
        }
        await load(realtime)
        watchSeatReview(spaceID, key: seatReviewKey, realtime)
      } else if let spaceID {
        retriedInvoices[spaceID] = nil
      }
    } catch {
      log.error("Failed to open billing portal", error: error)
      self.error = BillingError.message(for: error, forSpace: spaceID != nil)
      if seatReviewKey != nil { await load(realtime) }
    }
  }

  private func watchSeatReview(_ spaceID: Int64, key: String, _ realtime: RealtimeV2) {
    stopWatching()
    pollTask = Task { [weak self] in
      for _ in 0 ..< 60 {
        try? await Task.sleep(for: Self.pollInterval)
        guard !Task.isCancelled, let self,
              let account = self.billing?.spaces.first(where: { $0.spaceID == spaceID }),
              account.hasSeatReview, account.seatReview.reviewKey == key || account.seatReview.status == "processing"
        else { return }
        await self.load(realtime)
      }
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
