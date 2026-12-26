/// The account a queued transaction belongs to, in one signed-in run.
public struct TransactionOwner: Sendable, Hashable {
  public let accountID: Int64
  public let generation: UInt64

  public init(accountID: Int64, generation: UInt64) {
    self.accountID = accountID
    self.generation = generation
  }
}

/// Keeps queued transactions across launches.
public protocol TransactionPersistenceHandler: Sendable {
  func saveTransaction(_ transaction: TransactionWrapper, for owner: TransactionOwner) async throws
  func deleteTransaction(_ transactionId: TransactionId, for owner: TransactionOwner) async throws
  func loadTransactions(for owner: TransactionOwner) async throws -> [TransactionWrapper]
  func deleteAllTransactions(for owner: TransactionOwner) async throws
}
