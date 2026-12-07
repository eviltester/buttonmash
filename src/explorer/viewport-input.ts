import type { Frame, Locator, Page, Request } from 'playwright';
import { withDeadline } from '../core/async';

type Point = { x: number; y: number };
export type ViewportWindow = Window & { __bmViewportControls?: WeakMap<Element, string> };

export function hasVisibleHitPointInPage(
  target: Element | Element[],
  expectedSelector?: string,
): boolean {
  function composedParent(node: Element): Element | null {
    return (
      node.assignedSlot ?? node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null
    );
  }

  function isVisible(target: Element): boolean {
    const isNotRendered =
      target.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false;
    if (isNotRendered) return false;
    for (let node: Element | null = target; node; node = composedParent(node)) {
      const isHiddenOrInert =
        node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true';
      if (isHiddenOrInert) return false;
    }
    return true;
  }

  function centerInViewport(rect: DOMRect): Point | null {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    const clippedRectIsEmpty = left >= right || top >= bottom;
    if (clippedRectIsEmpty) return null;
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }

  function usesOnlyTranslationAndPositiveScale(frame: HTMLElement): boolean {
    for (let node: Element | null = frame; node; node = composedParent(node)) {
      const { transform, rotate, scale, perspective, offsetPath } = getComputedStyle(node);
      const hasRotationPerspectiveOrMotionPath =
        rotate !== 'none' || perspective !== 'none' || offsetPath !== 'none';
      if (hasRotationPerspectiveOrMotionPath) return false;

      const hasNonPositiveScale = scale.split(' ').some((factor) => parseFloat(factor) <= 0);
      if (hasNonPositiveScale) return false;
      if (transform === 'none') continue;

      const matrix = new DOMMatrixReadOnly(transform);
      const mixesAxes = Boolean(matrix.b || matrix.c);
      const hasUnsupportedMatrix = !matrix.is2D || mixesAxes || matrix.a <= 0 || matrix.d <= 0;
      if (hasUnsupportedMatrix) return false;
    }
    return true;
  }

  function pointInParentViewport(frame: HTMLElement, point: Point): Point {
    const rect = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    const contentLeft = frame.clientLeft + parseFloat(style.paddingLeft);
    const contentTop = frame.clientTop + parseFloat(style.paddingTop);
    return {
      x: rect.left + ((point.x + contentLeft) * rect.width) / frame.offsetWidth,
      y: rect.top + ((point.y + contentTop) * rect.height) / frame.offsetHeight,
    };
  }

  function hitsControlAtPoint(control: Element, { x, y }: Point): boolean {
    let hit = control.ownerDocument.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const shadowHit = hit.shadowRoot.elementFromPoint(x, y);
      const foundDeeperHit = shadowHit !== null && shadowHit !== hit;
      if (!foundDeeperHit) break;
      hit = shadowHit;
    }
    while (hit && hit !== control) hit = composedParent(hit);
    return hit === control;
  }

  function canHitTargetAtPoint(target: Element, point: Point): boolean {
    if (!hitsControlAtPoint(target, point)) return false;

    const view = target.ownerDocument.defaultView;
    const hasNoParentFrame = !view || view === view.parent;
    if (hasNoParentFrame) return true;
    const frame = view.frameElement as HTMLElement | null;
    const hasVisibleFrameBounds = !!frame?.offsetWidth && !!frame.offsetHeight && isVisible(frame);
    if (!hasVisibleFrameBounds) return false;
    if (!usesOnlyTranslationAndPositiveScale(frame)) return false;
    return canHitTargetAtPoint(frame, pointInParentViewport(frame, point));
  }

  const el = Array.isArray(target) ? target[0] : target;
  if (!el || !isVisible(el)) return false;
  if (expectedSelector !== undefined) {
    // A clone can copy the marker. Verify which node was marked during discovery.
    const view = el.ownerDocument.defaultView as ViewportWindow | null;
    const isDiscoveredControl = view?.__bmViewportControls?.get(el) === expectedSelector;
    if (!isDiscoveredControl) return false;
  }
  for (const rect of el.getClientRects()) {
    const point = centerInViewport(rect);
    const canHitControl = point !== null && canHitTargetAtPoint(el, point);
    if (canHitControl) return true;
  }
  return false;
}

export async function isControlVisible(
  loc: Locator,
  timeout: number,
  expectedSelector?: string,
): Promise<boolean> {
  return withDeadline(
    loc.evaluateAll(hasVisibleHitPointInPage, expectedSelector),
    timeout,
    'viewport hit test',
  );
}

export async function isFocusedControl(loc: Locator | null, timeout: number): Promise<boolean> {
  if (!loc) return false;
  return loc.evaluate(
    (el) => {
      if (!el.ownerDocument.hasFocus()) return false;
      const root = el.getRootNode() as Document | ShadowRoot;
      const controlHasFocus = root.activeElement === el && !el.shadowRoot?.activeElement;
      return controlHasFocus;
    },
    undefined,
    { timeout },
  );
}

export async function isFocusedAndVisible(
  loc: Locator,
  timeout: number,
  expectedSelector?: string,
): Promise<boolean> {
  const hasFocus = await isFocusedControl(loc, timeout);
  if (!hasFocus) return false;
  return isControlVisible(loc, timeout, expectedSelector);
}

export async function pressViewportKey(page: Page, key: string, timeout: number): Promise<void> {
  const mainFrame = page.mainFrame();
  let navigationRequest: Request | undefined;
  let resolveNavigationStart!: () => void;
  let resolveNavigation!: () => void;
  const navigationStart = new Promise<void>((resolve) => {
    resolveNavigationStart = resolve;
  });
  const navigation = new Promise<void>((resolve) => {
    resolveNavigation = resolve;
  });
  const rememberMainFrameNavigation = (request: Request) => {
    if (!request.isNavigationRequest()) return;
    try {
      if (request.frame() !== mainFrame) return;
    } catch {
      return;
    }
    navigationRequest = request;
    resolveNavigationStart();
  };
  const finishOnCommit = (frame: Frame) => {
    if (frame === mainFrame) resolveNavigation();
  };
  const finishOnFailure = (request: Request) => {
    if (request === navigationRequest) resolveNavigation();
  };
  page.on('request', rememberMainFrameNavigation);
  page.on('framenavigated', finishOnCommit);
  page.on('requestfailed', finishOnFailure);
  try {
    await page.keyboard.press(key);
    // The request event can arrive after the browser acknowledges the key press.
    const navigationStartWindow = Math.min(100, timeout);
    await withDeadline(navigationStart, navigationStartWindow, 'keyboard navigation start').catch(
      () => {},
    );
    if (navigationRequest) {
      await withDeadline(navigation, timeout, 'keyboard navigation').catch(() => {});
    }
  } finally {
    page.off('request', rememberMainFrameNavigation);
    page.off('framenavigated', finishOnCommit);
    page.off('requestfailed', finishOnFailure);
  }
}
