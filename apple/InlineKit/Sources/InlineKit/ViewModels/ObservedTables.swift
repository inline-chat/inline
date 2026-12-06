import GRDB

/// Whole tables, every row and column, as a region for `ValueObservation.tracking(regions:fetch:)`.
///
/// A declared region is fetched on a reader after each commit that touches it. `tracking { }` records the region
/// from each fetch instead, and GRDB can only refetch such a region on the writer, inside every commit that touches
/// it. Declare whole tables where the rows a fetch reads follow the data (ids read from other rows, parent chains);
/// `ObservedRegionTests` checks a declared region covers what the fetch reads.
func wholeTables(_ records: any TableRecord.Type...) -> [any DatabaseRegionConvertible] {
  records.map { Table($0.databaseTableName) }
}
