import Auth
import Foundation
import InlineProtocol
import Observation
import RealtimeV2

// MARK: - Availability

/// Whether the Plan row shows in settings. The server decides: `getBilling` succeeds once
/// billing is open for the account (INLINE_BILLING_OPEN, or the team rule before launch) and
/// fails with `billing_unavailable` otherwise. The last answer is kept per account, so the
/// row draws on the first frame and opening billing on the server needs no app release.
/// Debug builds and Inline team accounts always see it.
public enum BillingFeature {
  @MainActor
  public static func isAvailable(email: String?) -> Bool {
#if DEBUG
    true
#else
    email?.lowercased().hasSuffix("@inline.chat") == true || BillingAvailability.shared.isOpen
#endif
  }
}

@MainActor
@Observable
public final class BillingAvailability {
  public static let shared = BillingAvailability()

  /// The last answer for the signed-in account.
  public var isOpen: Bool {
    guard let userID = Auth.shared.getCurrentUserId() else { return false }
    return answers[userID] ?? defaults.bool(forKey: Self.key(userID))
  }

  private var answers: [Int64: Bool] = [:]
  @ObservationIgnored private var checking: Set<Int64> = []
  @ObservationIgnored private let defaults = UserDefaults.standard

  private init() {}

  /// Ask again on the next Settings visit so a running app picks up a rollout or pause.
  public func refresh(_ realtime: RealtimeV2) async {
    guard let userID = Auth.shared.getCurrentUserId(), checking.insert(userID).inserted else { return }
    defer { checking.remove(userID) }
    do {
      _ = try await realtime.send(.getBilling())
      record(open: true, userID: userID)
    } catch {
      // Only the server's explicit answer closes it; a dropped connection keeps the last one.
      if BillingError.reason(of: error) == "billing_unavailable" {
        record(open: false, userID: userID)
      }
    }
  }

  /// Billing screens report each successful or refused `getBilling` here.
  public func record(open: Bool, userID: Int64? = Auth.shared.getCurrentUserId()) {
    guard let userID else { return }
    if answers[userID] != open { answers[userID] = open }
    defaults.set(open, forKey: Self.key(userID))
  }

  private static func key(_ userID: Int64) -> String { "billing.open.\(userID)" }
}

// MARK: - Errors

/// What a billing call failure means for the person, from the server's reason code.
public enum BillingError {
  /// The server's reason (`already_subscribed`, `checkout_in_progress`, …) when it sent one.
  public static func reason(of error: any Error) -> String? {
    guard case let TransactionError2.rpcError(rpc) = error, rpc.errorCode == .badRequest else { return nil }
    return rpc.message.isEmpty ? nil : rpc.message
  }

  public struct Message: Equatable, Sendable {
    public let title: String
    public let body: String
  }

  public static func message(for error: any Error, forSpace: Bool) -> Message {
    if case let TransactionError2.rpcError(rpc) = error {
      switch rpc.errorCode {
      case .spaceAdminRequired:
        return Message(title: String(localized: "Admins Only"), body: String(localized: "Only admins of this space can change its plan."))
      case .rateLimit:
        return Message(title: String(localized: "Too Many Tries"), body: String(localized: "Wait a minute, then try again."))
      default:
        break
      }
    }
    switch reason(of: error) {
    case "already_subscribed":
      return Message(
        title: forSpace ? String(localized: "Space Already on a Plan") : String(localized: "You're Already on Pro"),
        body: String(localized: "Use Manage Billing to update your card or cancel.")
      )
    case "checkout_in_progress":
      return Message(
        title: String(localized: "Checkout in Progress"),
        body: forSpace
          ? String(localized: "A payment is already in progress for this space. Check the plan before trying again.")
          : String(localized: "A payment is already in progress. Check your plan before trying again.")
      )
    case "no_billable_members":
      return Message(title: String(localized: "No Paid Seats Needed"), body: String(localized: "Only full customer members count toward a Team plan."))
    case "seat_review_changed":
      return Message(title: String(localized: "Seat Review Updated"), body: String(localized: "Check the latest seat count and payment status before continuing."))
    case "not_payer":
      return Message(
        title: String(localized: "Managed by Another Admin"),
        body: String(localized: "Only the admin who pays for this plan can change its billing.")
      )
    case "no_subscription":
      return Message(title: String(localized: "Nothing to Manage"), body: String(localized: "There's no paid plan to manage yet."))
    case "unknown_plan":
      return Message(title: String(localized: "Plan Not Offered"), body: String(localized: "That plan isn't offered anymore. Reopen this page to see current plans."))
    case "billing_unavailable":
      return Message(title: String(localized: "Plans Aren't Available Yet"), body: String(localized: "Paid plans aren't open for your account yet."))
    default:
      return Message(
        title: String(localized: "Couldn't Open Payment"),
        body: String(localized: "The payment page didn't load. Check your connection and try again.")
      )
    }
  }
}

// MARK: - Formatting

/// Display strings for billing plans, shared by the macOS and iOS settings.
public enum BillingFormat {
  /// The plan's name. The period lives in the price ("$100 a year"), not the name.
  public static func planName(_ plan: String) -> String {
    switch plan {
    case "pro": "Pro"
    case "believer": "Believer"
    case "team": "Team"
    case "business": "Business"
    case "enterprise": "Enterprise"
    default: plan.capitalized
    }
  }

  /// A failed card pauses Pro, not the plan: the payer can fix it, and other admins see why it stopped.
  public static func showsPlan(_ account: BillingAccount) -> Bool {
    account.hasSubscription && (account.isPro || account.subscription.canManage || isPastDue(account.subscription))
  }

  /// Why a bot wasn't created, when the server refused it for the plan's bot limit.
  public static func botLimit(_ error: any Error) -> String? {
    guard BillingError.reason(of: error) == "bot_limit" else { return nil }
    return String(localized: "You have as many bots as your plan allows. Delete one to add another.")
  }

  /// Added to the delete confirmation of a space with a plan.
  public static let deletingSpaceEndsPlan = String(localized: "This also ends the space’s plan.")

  /// "$100 a year", "$200 every 3 years", "$200 a year per member".
  public static func price(_ offer: BillingPlanOffer) -> String {
    "\(dollars(offer.usdCents))\(period(offer.interval))\(offer.perSeat ? " per member" : "")"
  }

  private static func period(_ interval: String) -> String {
    switch interval {
    case "month": " a month"
    case "year": " a year"
    case "three_years": " every 3 years"
    default: ""
    }
  }

  /// What Pro adds for a person. Only what the server enforces today.
  public static let personalPitch = "Get the verified Pro badge and create up to 500 bots instead of 50."

  /// What a space plan adds. Only what the server enforces today.
  public static let spacePitch =
    "Space plans include Grid transcription and the verified Pro badge for members. Guests, bots and Inline staff don’t count toward the price."

  public static func seats(_ account: BillingAccount) -> String {
    let paid = account.subscription.seats
    let extra = max(0, account.billableMembers - paid)
    let members = account.billableMembers == 1 ? "1 billable member" : "\(account.billableMembers) billable members"
    let seats = paid == 1 ? "1 paid seat" : "\(paid) paid seats"
    return extra > 0 ? "\(members) · \(seats) · \(extra) pending" : "\(members) · \(seats)"
  }

  public static func reviewDetails(_ review: BillingSeatReview, paid: Int32, canPay: Bool = true) -> String {
    let extra = max(0, review.targetSeats - paid)
    let count = extra == 1 ? "1 additional seat" : "\(extra) additional seats"
    switch review.status {
    case "payment_window":
      guard canPay else { return "The payer has a payment in progress for \(count)." }
      return "Finish payment in the original browser window. If it’s closed, wait for the pending payment to expire before trying again."
    case "reconcile":
      return "We couldn’t verify the seat count or price with Stripe. Contact Inline before making another payment."
    case "processing":
      return "Checking payment for \(count). Your paid seats stay active."
    case "payment_needed":
      guard canPay else { return "Payment is pending for \(count). The paid seats stay active." }
      return "Payment needed for \(count). Your paid seats stay active. Retry the existing invoice, then check the card for renewal in Manage Billing."
    case "blocked":
      return "Seat increases are paused. The payer needs an active plan and admin access."
    default:
      let action = switch review.status {
      case "overdue": "The review period ended. Extra members can still chat."
      case "review" where canPay && !review.hasReviewKey:
        "The roster changed. Close the earlier review and wait for an updated seat count."
      case "review": canPay ? "Finish reviewing \(count) in your browser." : "The payer is reviewing \(count)."
      default: canPay ? "Review \(count) by \(date(review.reviewBy))."
        : "The review for \(count) is due by \(date(review.reviewBy))."
      }
      let estimate = review.hasEstimateUsdCents
        ? " About \(dollars(review.estimateUsdCents)) for the rest of the year, plus applicable tax." : ""
      return action + estimate
    }
  }

  public static func rosterChange(_ account: BillingAccount) -> String? {
    guard account.hasSeatReview, account.hasBillableMembers else { return nil }
    let review = account.seatReview
    if review.targetSeats < account.billableMembers {
      return "This review covers \(review.targetSeats) seats. Later additions will be reviewed separately."
    }
    guard review.targetSeats > account.billableMembers,
          ["payment_needed", "payment_window"].contains(review.status) else { return nil }
    return "This invoice still covers \(review.targetSeats) seats. If you need fewer, let this payment expire and review the new count."
  }

  public static func temporaryAccess(_ account: BillingAccount) -> String? {
    guard account.hasSeatReview, account.billableMembers > account.subscription.seats else { return nil }
    let count = account.seatReview.provisionalSeats
    if count == 0 { return "Extra members need a paid seat to start Grid transcription." }
    let temporary = count == 1 ? "1 extra member has" : "\(count) extra members have"
    return "\(temporary) temporary Team access. Everyone can still chat."
  }

  public static func renewalAfterReview(_ review: BillingSeatReview) -> String {
    "If approved, \(review.targetSeats) seats renew at \(dollars(review.renewalUsdCents)) a year before tax."
  }

  public static func reviewAction(_ review: BillingSeatReview) -> String {
    switch review.status {
    case "payment_needed": "Retry Payment…"
    case "review": "Continue Review…"
    default: "Review and Pay…"
    }
  }

  public static let paymentFooter =
    "Plans renew automatically until canceled. Stripe shows the final total before you pay. Your statement shows LINK.COM*."

  /// The iPhone app can't open billing, so there it says where to go.
  private static var updateCard: String {
    #if os(iOS)
    String(localized: "Payment failed. Update your card where you subscribed to keep your plan.")
    #else
    String(localized: "Payment failed. Update your card to keep your plan.")
    #endif
  }

  /// The one line under an active plan: renewal, end, or why it needs attention.
  public static func status(_ sub: BillingSubscription) -> String {
    let end = sub.hasPaidThrough ? date(sub.paidThrough) : nil
    var text: String = switch sub.funding {
    case "stripe":
      if sub.status == "past_due" {
        sub.canManage ? updateCard : String(localized: "Payment failed. The payer needs to update their card.")
      } else if sub.cancelAtPeriodEnd, let end {
        String(localized: "Ends \(end)")
      } else if let end {
        String(localized: "Renews \(end)")
      } else {
        String(localized: "Active")
      }
    case "comp":
      end.map { String(localized: "Provided by Inline until \($0)") } ?? String(localized: "Provided by Inline")
    case "wallet":
      if sub.hasRenewalUsdCents {
        "\(dollars(sub.renewalUsdCents))\(period(sub.interval))"
      } else {
        end.map { String(localized: "Paid from credit through \($0)") } ?? String(localized: "Paid from credit")
      }
    default:
      end.map { String(localized: "Prepaid through \($0)") } ?? String(localized: "Active")
    }
    if sub.seats > 1 { text += " · \(sub.seats) seats" }
    if sub.funding == "stripe", !sub.canManage, sub.status != "past_due" {
      text += " · Managed by the payer"
    }
    return text
  }

  /// "Pro · Renews Feb 27, 2027"
  public static func summary(_ sub: BillingSubscription) -> String {
    "\(planName(sub.plan)) · \(status(sub))"
  }

  public static func isPastDue(_ sub: BillingSubscription) -> Bool {
    sub.funding == "stripe" && sub.status == "past_due"
  }

  /// The line under a plan paid from credit: its next payment, or its end once the credit is used up.
  public static func creditPayment(_ account: BillingAccount, now: Date = .now) -> String? {
    let sub = account.subscription
    guard showsPlan(account), sub.funding == "wallet", sub.hasRenewalUsdCents, sub.hasPaidThrough,
          sub.paidThrough > Int64(now.timeIntervalSince1970) else { return nil }
    if account.wallet.hasCoversUntil, account.wallet.coversUntil <= sub.paidThrough {
      return String(localized: "Ends \(date(sub.paidThrough)) unless credit is added")
    }
    return String(localized: "Next payment from credit on \(date(sub.paidThrough))")
  }

  /// "0.03 BTC · Lasts until about Jun 20, 2027". A date only while the credit still covers a payment.
  public static func credit(_ account: BillingAccount) -> String {
    let left = wallet(account.wallet)
    guard account.wallet.hasCoversUntil, account.wallet.coversUntil > account.subscription.paidThrough else { return left }
    return "\(left) · \(String(localized: "Lasts until about \(date(account.wallet.coversUntil))"))"
  }

  /// Remaining credit, BTC trimmed to what a person reads (0.0084 BTC, not 0.00841200).
  public static func wallet(_ wallet: BillingWallet) -> String {
    var parts: [String] = []
    if wallet.hasUsdCents { parts.append(dollars(wallet.usdCents, cents: true)) }
    if wallet.hasBtcSats {
      let formatter = NumberFormatter()
      formatter.numberStyle = .decimal
      formatter.usesSignificantDigits = true
      formatter.maximumSignificantDigits = 2
      let btc = Double(wallet.btcSats) / 100_000_000
      parts.append("\(formatter.string(from: NSNumber(value: btc)) ?? "\(btc)") BTC")
    }
    return parts.joined(separator: " · ")
  }

  private static func dollars(_ cents: Int64, cents showCents: Bool = false) -> String {
    let formatter = NumberFormatter()
    formatter.numberStyle = .currency
    formatter.currencyCode = "USD"
    formatter.maximumFractionDigits = showCents || cents % 100 != 0 ? 2 : 0
    formatter.minimumFractionDigits = formatter.maximumFractionDigits
    return formatter.string(from: NSNumber(value: Double(cents) / 100)) ?? "$\(cents / 100)"
  }

  /// Its spaces don't break, so a narrow screen never splits a date over two lines.
  private static func date(_ seconds: Int64) -> String {
    Date(timeIntervalSince1970: TimeInterval(seconds)).formatted(date: .abbreviated, time: .omitted)
      .replacingOccurrences(of: " ", with: "\u{a0}")
  }
}

public extension GetBillingResult {
  /// Don't advertise free spaces when only personal checkout is offered.
  var visibleSpaceAccounts: [BillingAccount] {
    let hasSpaceOffers = plans.contains(where: \.forSpace)
    return spaces.filter { hasSpaceOffers || $0.hasSubscription || $0.hasWallet }
  }

  /// A badge is a reason to refresh. Only the selected account, plan, period and payer confirm a purchase.
  func confirmedSubscription(for offer: BillingPlanOffer, spaceID: Int64?) -> BillingSubscription? {
    guard offer.forSpace == (spaceID != nil) else { return nil }
    let account: BillingAccount? = if let spaceID { spaces.first { $0.spaceID == spaceID } } else { me }
    guard let account, account.isPro, account.hasSubscription else { return nil }
    let sub = account.subscription
    guard sub.plan == offer.plan, sub.interval == offer.interval, sub.status == "active",
          sub.funding == "stripe" ? sub.canManage : (sub.funding == "prepaid" && offer.interval == "none")
    else { return nil }
    return sub
  }
}
