import ExpoModulesCore
import UIKit

public final class ScrollEdgeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LvtianScrollEdge")
    View(ScrollEdgeView.self) {
      Prop("edgeHeight") { (view, height: CGFloat) in
        view.edgeHeight = height
      }
    }
  }
}

final class ScrollEdgeView: ExpoView {
  var edgeHeight: CGFloat = 0 {
    didSet { setNeedsLayout() }
  }

  private let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterialLight))
  private let fade = UIView()
  private let gradient = CAGradientLayer()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    blur.isUserInteractionEnabled = false
    blur.accessibilityElementsHidden = true
    gradient.colors = [UIColor.black.cgColor, UIColor.black.cgColor, UIColor.clear.cgColor]
    gradient.locations = [0, 0.35, 1]
    fade.layer.addSublayer(gradient)
    addSubview(blur)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if subviews.last !== blur { bringSubviewToFront(blur) }
    let frame = CGRect(x: 0, y: 0, width: bounds.width, height: min(bounds.height, max(0, edgeHeight)))
    guard blur.frame != frame else { return }
    blur.frame = frame
    fade.frame = blur.bounds
    gradient.frame = fade.bounds
    // UIKit copies a visual effect's mask. Reassign it after resizing.
    blur.mask = fade
  }
}
