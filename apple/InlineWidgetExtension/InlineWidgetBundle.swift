import SwiftUI
import WidgetKit

@main
struct InlineWidgetBundle: WidgetBundle {
  var body: some Widget {
    InboxWidget()
    PeopleWidget()
    ChatWidget()
  }
}
