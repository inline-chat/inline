import Foundation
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
    #expect(BillingFormat.price(offer("believer", "three_years", cents: 20_000)) == "$200 for 3 years")
    #expect(BillingFormat.price(offer("team", "year", cents: 20_000, perSeat: true)) == "$200 a year per member")
  }

  @Test func yearlyProNoLongerClaimsFreeMonths() {
    #expect(BillingFormat.offerDescription(offer("pro", "year", cents: 10_000)) == "$100 a year")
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
  }

  @Test func errorsExplainTheServerReason() {
    #expect(BillingError.reason(of: refusal("checkout_in_progress")) == "checkout_in_progress")
    #expect(BillingError.message(for: refusal("checkout_in_progress"), forSpace: true).title == "Checkout in Progress")
    #expect(BillingError.message(for: refusal("already_subscribed"), forSpace: false).title == "You're Already on Pro")
    #expect(BillingError.message(for: refusal("not_payer"), forSpace: true).title == "Managed by Another Admin")
    #expect(BillingError.message(for: refusal("", code: .spaceAdminRequired), forSpace: true).title == "Admins Only")
  }

  @Test func unknownFailuresStayGeneric() {
    #expect(BillingError.reason(of: TransactionError2.timeout) == nil)
    #expect(BillingError.message(for: TransactionError2.timeout, forSpace: false).title == "Couldn't Open Payment")
  }
}
