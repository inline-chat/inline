/// Where Next and Previous Unread Chat go in sidebar order.
public enum SidebarUnreadNavigation {
  /// The nearest unread row past the open one, going around the end so that pressing on visits every
  /// unread chat. Nil when no other row is unread. With no row open it starts from the end it comes from.
  public static func target(from open: Int?, count: Int, forward: Bool, isUnread: (Int) -> Bool) -> Int? {
    guard count > 0 else { return nil }
    let start = open ?? (forward ? -1 : count)
    for step in 1 ... count {
      let index = ((start + (forward ? step : -step)) % count + count) % count
      if index != open, isUnread(index) { return index }
    }
    return nil
  }
}
