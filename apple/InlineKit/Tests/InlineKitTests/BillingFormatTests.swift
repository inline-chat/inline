import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
import RealtimeV2
import Testing

@Suite("Billing copy")
struct BillingFormatTests {
  private func offer(_ plan: String, _ interval: String, cents: Int64, perSeat: Bool = false) -> BillingPlanOffer {
    BillingPlanOffer.with {
      $0.code = "\(plan)-\(interval)"
      $0.plan = plan
      $0.interval = interval
      $0.usdCents = cents
      $0.perSeat = perSeat
    }
  }

  private func refusal(_ reason: String, code: InlineProtocol.RpcError.Code = .badRequest) -> TransactionError2 {
    .rpcError(.with {
      $0.errorCode = code
      $0.message = reason
      $0.code = 400
    })
  }

  @Test func pricesReadAsPlainSentences() {
    #expect(BillingFormat.price(offer("pro", "year", cents: 10_000)) == "$100 a year")
    #expect(BillingFormat.price(offer("pro", "month", cents: 1_000)) == "$10 a month")
    #expect(BillingFormat.price(offer("believer", "three_years", cents: 20_000)) == "$200 every 3 years")
    #expect(BillingFormat.price(offer("team", "year", cents: 20_000, perSeat: true)) == "$200 a year per member")
  }

  @Test func onlyThePurchasedSubscriptionConfirmsCheckout() {
    let selected = offer("pro", "year", cents: 10_000)
    var result = GetBillingResult()
    result.me.isPro = true
    result.me.subscription = .with {
      $0.plan = "pro"
      $0.interval = "year"
      $0.funding = "comp"
      $0.status = "active"
    }
    #expect(result.confirmedSubscription(for: selected, spaceID: nil) == nil)
    result.me.subscription.funding = "stripe"
    #expect(result.confirmedSubscription(for: selected, spaceID: nil) == nil)
    result.me.subscription.canManage = true
    #expect(result.confirmedSubscription(for: selected, spaceID: nil) == result.me.subscription)
    result.me.subscription.interval = "month"
    #expect(result.confirmedSubscription(for: selected, spaceID: nil) == nil)
    result.me.subscription.interval = "year"
    result.me.subscription.status = "past_due"
    #expect(result.confirmedSubscription(for: selected, spaceID: nil) == nil)
    result.me.subscription.status = "active"
    result.me.subscription.plan = "believer"
    #expect(result.confirmedSubscription(for: selected, spaceID: nil) == nil)
  }

  @Test func onlyTheSelectedSpaceCanConfirmAndExistingPlansStayVisible() {
    var selected = offer("team", "year", cents: 20_000, perSeat: true)
    selected.forSpace = true
    var result = GetBillingResult()
    result.spaces = [.with { $0.spaceID = 1 }, .with {
      $0.spaceID = 2
      $0.isPro = true
      $0.subscription = .with {
        $0.plan = "team"
        $0.interval = "year"
        $0.status = "active"
        $0.funding = "stripe"
        $0.canManage = true
      }
    }]
    #expect(result.visibleSpaceAccounts.map(\.spaceID) == [2])
    result.plans = [selected]
    #expect(result.visibleSpaceAccounts.map(\.spaceID) == [1, 2])
    #expect(result.confirmedSubscription(for: selected, spaceID: 1) == nil)
    #expect(result.confirmedSubscription(for: selected, spaceID: 2) != nil)
  }

  @Test func pushedBadgeSurvivesStorageAndClearsOnCancellation() throws {
    let database = AppDatabase.empty()
    try database.dbWriter.write { db in
      var update = InlineProtocol.UpdateUpdatedUser()
      update.user.id = 312
      update.user.badge.kind = .pro
      try update.apply(db)
      #expect(try InlineKit.User.fetchOne(db, id: 312)?.badge == .pro)
      update.user.badge.kind = .believer
      try update.apply(db)
      #expect(try InlineKit.User.fetchOne(db, id: 312)?.badge == .believer)
      update.user.clearBadge()
      try update.apply(db)
      let user = try #require(try InlineKit.User.fetchOne(db, id: 312))
      #expect(user.badge == nil)
    }
  }

  @Test func planNamesDropThePeriod() {
    #expect(BillingFormat.planName("pro") == "Pro")
    #expect(BillingFormat.planName("team") == "Team")
  }

  @Test func btcCreditIsTrimmed() {
    let wallet = BillingWallet.with { $0.btcSats = 841_200 }
    #expect(BillingFormat.wallet(wallet) == "0.0084 BTC")
  }

  @Test func compAndCreditPlansSayWhoPays() {
    let comp = BillingSubscription.with {
      $0.funding = "comp"
      $0.status = "active"
    }
    #expect(BillingFormat.status(comp) == "Provided by Inline")
    let credit = BillingSubscription.with {
      $0.plan = "business"
      $0.funding = "wallet"
      $0.status = "active"
      $0.seats = 5
      $0.paidThrough = 1_804_680_000
    }
    #expect(BillingFormat.summary(credit).hasPrefix("Business · Paid from credit through "))
    #expect(BillingFormat.summary(credit).hasSuffix(" · 5 seats"))
  }

  @Test func aCreditPlanShowsItsPriceNextPaymentAndHowLongTheCreditLasts() {
    let now = Date(timeIntervalSince1970: 1_804_248_000)
    var account = BillingAccount.with {
      $0.isPro = true
      $0.subscription = .with {
        $0.plan = "business"
        $0.interval = "month"
        $0.funding = "wallet"
        $0.status = "active"
        $0.seats = 5
        $0.paidThrough = 1_804_680_000
        $0.renewalUsdCents = 15_000
      }
      $0.wallet = .with {
        $0.btcSats = 3_000_000
        $0.coversUntil = 1_813_492_800
      }
    }
    #expect(BillingFormat.summary(account.subscription) == "Business · $150 a month · 5 seats")
    #expect(BillingFormat.creditPayment(account, now: now)?.hasPrefix("Next payment from credit on ") == true)
    #expect(BillingFormat.credit(account).hasPrefix("0.03 BTC · Lasts until about "))

    // Used up: no payment is coming, so say when the plan ends instead.
    account.wallet = .with {
      $0.btcSats = 0
      $0.coversUntil = 1_804_680_000
    }
    #expect(BillingFormat.creditPayment(account, now: now)?.hasPrefix("Ends ") == true)
    #expect(BillingFormat.credit(account) == "0 BTC")

    // No bitcoin price right now, so no estimate.
    account.wallet = .with { $0.btcSats = 3_000_000 }
    #expect(BillingFormat.creditPayment(account, now: now)?.hasPrefix("Next payment ") == true)
    #expect(BillingFormat.credit(account) == "0.03 BTC")

    // A date that has passed, or a plan that is over, promises nothing.
    #expect(BillingFormat.creditPayment(account, now: now.addingTimeInterval(7 * 86_400)) == nil)
    account.isPro = false
    #expect(BillingFormat.creditPayment(account, now: now) == nil)
    account.isPro = true

    account.subscription.funding = "stripe"
    #expect(BillingFormat.creditPayment(account, now: now) == nil)
  }

  @Test func aFailedCardKeepsThePlanInView() {
    var account = BillingAccount.with {
      $0.subscription = .with {
        $0.plan = "pro"
        $0.funding = "stripe"
        $0.status = "past_due"
        $0.canManage = true
      }
    }
    #expect(BillingFormat.showsPlan(account))
    #expect(BillingFormat.status(account.subscription).contains("Update your card"))
    account.subscription.canManage = false
    #expect(BillingFormat.showsPlan(account))
    #expect(BillingFormat.status(account.subscription).contains("The payer needs to update their card"))
    account.subscription.status = "incomplete"
    #expect(!BillingFormat.showsPlan(account))
    #expect(!BillingFormat.showsPlan(BillingAccount()))
  }

  @Test func seatReviewMatchesTheServerWireFormat() throws {
    // Encoded using the server’s TypeScript BillingAccount and CreateBillingPortalInput codecs.
    let bytes = try #require(Data(base64Encoded: "CCoaAigFKAcyLAgHEgdwZW5kaW5nGICX2NkGIgxmaXJzdC1yZXZpZXcooJwBMODFCDgCQIkn"))
    let account = try BillingAccount(serializedBytes: bytes)
    #expect(account.spaceID == 42)
    #expect(account.subscription.seats == 5)
    #expect(account.billableMembers == 7)
    #expect(account.seatReview.targetSeats == 7)
    #expect(account.seatReview.reviewBy == 1_798_704_000)
    #expect(account.seatReview.estimateUsdCents == 20_000)
    #expect(account.seatReview.renewalUsdCents == 140_000)
    #expect(account.seatReview.provisionalSeats == 2)
    #expect(account.seatReview.payerUserID == 5001)
    let request = CreateBillingPortalInput.with {
      $0.spaceID = account.spaceID
      $0.seatReviewKey = account.seatReview.reviewKey
    }
    #expect(try request.serializedData().base64EncodedString() == "CCoSDGZpcnN0LXJldmlldw==")
  }

  @Test func annualSeatReviewKeepsPaidSeatsSeparateAndRetriesTheInvoice() throws {
    var account = BillingAccount()
    account.spaceID = 42
    account.billableMembers = 7
    account.subscription.seats = 5
    account.seatReview = .with {
      $0.status = "pending"
      $0.targetSeats = 7
      $0.estimateUsdCents = 20_000
      $0.renewalUsdCents = 140_000
      $0.reviewKey = "first-review"
    }
    #expect(BillingFormat.seats(account) == "7 billable members · 5 paid seats · 2 pending")
    #expect(BillingFormat.reviewDetails(account.seatReview, paid: 5).contains("$200"))
    #expect(BillingFormat.renewalAfterReview(account.seatReview).contains("7 seats"))
    #expect(BillingFormat.reviewAction(account.seatReview) == "Review and Pay…")
    account.seatReview.status = "payment_needed"
    #expect(BillingFormat.reviewAction(account.seatReview) == "Retry Payment…")
    #expect(BillingFormat.rosterChange(account) == nil)
    account.billableMembers = 6
    #expect(BillingFormat.rosterChange(account)?.contains("invoice still covers 7 seats") == true)
    account.billableMembers = 8
    #expect(BillingFormat.rosterChange(account)?.contains("reviewed separately") == true)
    account.billableMembers = 7
    #expect(!BillingFormat.reviewDetails(account.seatReview, paid: 5).contains("$200"))
    #expect(BillingFormat.reviewDetails(account.seatReview, paid: 5).contains("card for renewal"))
    #expect(!BillingFormat.reviewDetails(account.seatReview, paid: 5, canPay: false).contains("Retry"))
    #expect(BillingFormat.temporaryAccess(account)?.contains("need a paid seat") == true)
    account.seatReview.provisionalSeats = 1
    #expect(BillingFormat.temporaryAccess(account)?.contains("1 extra member has") == true)
    account.seatReview.provisionalSeats = 2
    #expect(BillingFormat.temporaryAccess(account)?.contains("2 extra members have") == true)
    account.seatReview.status = "reconcile"
    #expect(BillingFormat.reviewDetails(account.seatReview, paid: 5).contains("Contact Inline"))
    account.seatReview.status = "overdue"
    #expect(BillingFormat.reviewDetails(account.seatReview, paid: 5).contains("still chat"))
    let review = CreateBillingPortalTransaction(spaceID: 42, seatReviewKey: account.seatReview.reviewKey)
    guard case let .createBillingPortal(input) = review.input(from: review.context) else {
      Issue.record("Missing seat review")
      return
    }
    #expect(input.spaceID == 42)
    #expect(input.seatReviewKey == "first-review")
    let manage = CreateBillingPortalTransaction(spaceID: 42)
    guard case let .createBillingPortal(portal) = manage.input(from: manage.context) else {
      Issue.record("Missing normal portal")
      return
    }
    #expect(!portal.hasSeatReviewKey)
    account.subscription.seats = 7
    #expect(!BillingFormat.seats(account).contains("pending"))
  }

  @Test func errorsExplainTheServerReason() {
    #expect(BillingError.reason(of: refusal("checkout_in_progress")) == "checkout_in_progress")
    #expect(BillingError.message(for: refusal("checkout_in_progress"), forSpace: true).title == "Checkout in Progress")
    #expect(BillingError.message(for: refusal("already_subscribed"), forSpace: false).title == "You're Already on Pro")
    #expect(BillingError.message(for: refusal("not_payer"), forSpace: true).title == "Managed by Another Admin")
    #expect(BillingError.message(for: refusal("", code: .spaceAdminRequired), forSpace: true).title == "Admins Only")
  }

  @Test func onlyTheBotLimitGetsItsOwnMessage() {
    #expect(BillingFormat.botLimit(refusal("bot_limit"))?.contains("as many bots as your plan allows") == true)
    #expect(BillingFormat.botLimit(refusal("Bad request")) == nil)
    #expect(BillingFormat.botLimit(TransactionError2.timeout) == nil)
  }

  @Test func unknownFailuresStayGeneric() {
    #expect(BillingError.reason(of: TransactionError2.timeout) == nil)
    #expect(BillingError.message(for: TransactionError2.timeout, forSpace: false).title == "Couldn't Open Payment")
  }
}
