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

  /// "$100 a year", "$200 every 3 years", "$200 a year per member".
  public static func price(_ offer: BillingPlanOffer) -> String {
    let amount = dollars(offer.usdCents)
    let period = switch offer.interval {
    case "month": " a month"
    case "year": " a year"
    case "three_years": " every 3 years"
    default: ""
    }
    return "\(amount)\(period)\(offer.perSeat ? " per member" : "")"
  }

  /// What Pro adds for a person. Only what the server enforces today.
  public static let personalPitch = "Get a profile badge and create up to 500 bots instead of 50."

  /// What a space plan adds. Only what the server enforces today.
  public static let spacePitch =
    "Space plans include Grid transcription for everyone in the space."

  public static let paymentFooter =
    "Plans renew automatically until canceled. Stripe shows the final total before you pay. Your statement shows LINK.COM*."

  /// The one line under an active plan: renewal, end, or why it needs attention.
  public static func status(_ sub: BillingSubscription) -> String {
    let end = sub.hasPaidThrough ? date(sub.paidThrough) : nil
    var text: String = switch sub.funding {
    case "stripe":
      if sub.status == "past_due" {
        sub.canManage ? String(localized: "Payment failed. Update your card to keep your plan.") : String(localized: "Payment failed. The payer needs to update their card.")
      } else if sub.cancelAtPeriodEnd, let end {
        String(localized: "Ends \(end)")
      } else if let end {
        String(localized: "Renews \(end)")
      } else {
        String(localized: "Active")
      }
    case "comp":
      end.map { String(localized: "Provided by Inline until \($0)") } ?? String(localized: "Provided by Inline")
    default:
      end.map { String(localized: "Prepaid through \($0)") } ?? String(localized: "Active")
    }
    if sub.seats > 1 { text += " · \(sub.seats) members" }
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

  private static func date(_ seconds: Int64) -> String {
    Date(timeIntervalSince1970: TimeInterval(seconds)).formatted(date: .abbreviated, time: .omitted)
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
