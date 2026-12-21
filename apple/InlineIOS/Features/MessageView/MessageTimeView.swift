import InlineKit
import InlineMessageLayout
import UIKit

/// Time and delivery status. Both pieces sit at frames derived from the planned time frame.
final class MessageTimeView: UIView {
  private let pillView = UIView()
  private let textView = MessageTextView()
  let statusView = MessageDeliveryStatusView()
  private var statusSize: CGSize = .zero
  private var pillPadding: CGSize = .zero

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    statusView.contentMode = .scaleAspectFit
    pillView.backgroundColor = UIColor.black.withAlphaComponent(0.6)
    pillView.isHidden = true
    addSubview(pillView)
    addSubview(textView)
    addSubview(statusView)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(
    time: TextLayout,
    status: MessageSendingStatus?,
    statusSize: CGSize,
    statusColor: UIColor,
    pillPadding: CGSize?,
    sameMessage: Bool
  ) {
    self.pillPadding = pillPadding ?? .zero
    pillView.isHidden = pillPadding == nil
    textView.setLayout(time)
    self.statusSize = statusSize
    statusView.tintColor = statusColor
    statusView.configure(status, sameMessage: sameMessage)
    layoutPieces()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    layoutPieces()
  }

  private func layoutPieces() {
    pillView.frame = bounds
    pillView.layer.cornerRadius = bounds.height / 2
    let time = textView.layout.size
    textView.textFrame = CGRect(
      x: pillPadding.width,
      y: (bounds.height - time.height) / 2,
      width: time.width,
      height: time.height
    )
    statusView.frame = CGRect(
      x: bounds.width - pillPadding.width - statusSize.width,
      y: (bounds.height - statusSize.height) / 2,
      width: statusSize.width,
      height: statusSize.height
    )
  }

  static func symbolSize(traits: UITraitCollection) -> CGSize {
    let side = ChatTypography.font(11, style: .caption2, compatibleWith: traits).pointSize
    return CGSize(width: side, height: side)
  }
}
