/**
 * Action planning + execution. Given a chosen element (or none), we pick a
 * weighted action, gate it through the safety rules (dry-run + destructive
 * classification), then perform it with Playwright. Mutating actions on
 * destructive controls are downgraded to a harmless hover.
 */
import { errors, type Locator, type Page } from 'playwright';

import type { ResolvedConfig } from '../config/load';
import { withDeadline } from '../core/async';
import { normalizeUrl } from '../core/hash';
import { combineRegexes, compileRegexes } from '../core/regex';
import type { Rng } from '../core/rng';
import type { ActionKind, ElementDescriptor, FormDescriptor } from '../core/types';
import { classifyControl } from '../guardrails/destructive';
import { navigationBlockedPatterns } from '../guardrails/fence';
import type { SignalRecorder } from '../detectors/recorder';
import { addCanary, type DetectorState } from '../detectors/page-checks';
import { controlRoot, controlSelector } from './discover';
import { fillAndSubmit, formIsUnsafe } from './form-runner';
import { FUZZ_KEYS, fuzzValue, numericFuzzValue } from './fuzz';
import { assertUncovered } from './hit-test';
import { pathGuardReason } from './route-guard';
import {
  isControlVisible,
  isFocusedAndVisible,
  isFocusedControl,
  pressViewportKey,
} from './viewport-input';

/** Action kinds that carry a tunable weight (everything except 'submit-form',
 *  which the runner elects explicitly rather than via weighted random pick). */
type WeightedKind = Exclude<ActionKind, 'submit-form'>;

const PAGE_LEVEL: WeightedKind[] = ['scroll', 'resize', 'back', 'forward'];
const TEXT_TYPES = new Set([
  null,
  '',
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
  'number',
]);

export interface ActionContext {
  page: Page;
  rng: Rng;
  cfg: ResolvedConfig;
  runId: string;
  step: number;
  state: DetectorState;
  recorder: SignalRecorder;
  reachableFormControls?: ReadonlySet<string>;
}

export interface Plan {
  kind: ActionKind;
  el?: ElementDescriptor;
  form?: FormDescriptor;
}

export interface ActionResult {
  kind: ActionKind;
  target?: string;
  selector?: string;
  fp?: string;
  value?: string;
  navigated: boolean;
  // --- set for 'submit-form' ---
  submitted?: boolean;
  fieldsFilled?: number;
  retries?: number;
  formKey?: string;
}

function isTextEntry(el: ElementDescriptor): boolean {
  return (
    el.editable ||
    el.tag === 'textarea' ||
    el.role === 'textbox' ||
    (el.tag === 'input' && TEXT_TYPES.has(el.type))
  );
}

function isToggle(el: ElementDescriptor): boolean {
  return (
    (el.tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) ||
    el.role === 'checkbox' ||
    el.role === 'radio' ||
    el.role === 'switch'
  );
}

function elementKinds(el: ElementDescriptor, viewportOnly: boolean): WeightedKind[] {
  const kinds: WeightedKind[] = ['click', 'dblclick', 'hover', 'key'];
  const skipReadOnlyInput = viewportOnly && el.readOnly === true;
  if (isTextEntry(el) && !skipReadOnlyInput) kinds.push('type');
  if (el.tag === 'select' || el.role === 'combobox') kinds.push('select');
  if (isToggle(el)) kinds.push('check');
  return kinds;
}

export function hasEnabledElementAction(cfg: ResolvedConfig, el: ElementDescriptor): boolean {
  return elementKinds(el, cfg.explore.viewportOnly).some((kind) => cfg.explore.weights[kind] > 0);
}

/** Build a weighted action plan from a (possibly undefined) chosen element. */
export function planAction(
  rng: Rng,
  cfg: ResolvedConfig,
  el?: ElementDescriptor,
): Plan | undefined {
  const w = cfg.explore.weights;
  const candidates: { item: Plan; weight: number }[] = [];

  for (const kind of PAGE_LEVEL) {
    candidates.push({ item: { kind }, weight: w[kind] });
  }
  if (el) {
    for (const kind of elementKinds(el, cfg.explore.viewportOnly)) {
      candidates.push({ item: { kind, el }, weight: w[kind] });
    }
  }
  // A zero-weight fallback can select an action the run disabled. Viewport-only
  // exploration stops planning when this control has no enabled action.
  if (cfg.explore.viewportOnly) {
    const enabled = candidates.filter(({ weight }) => weight > 0);
    return enabled.length > 0 ? rng.weightedPick(enabled) : undefined;
  }
  if (candidates.length === 0) return { kind: 'scroll' };
  return rng.weightedPick(candidates);
}

const MUTATING: ReadonlySet<ActionKind> = new Set([
  'click',
  'dblclick',
  'type',
  'select',
  'check',
  'key',
]);

/**
 * Apply safety gates. Destructive controls and (in dry-run) all mutating
 * actions are downgraded to a hover so we still observe the control without
 * triggering it. Returns the (possibly downgraded) plan.
 */
export function gatePlan(plan: Plan, cfg: ResolvedConfig, recorder: SignalRecorder): Plan {
  const { el, kind } = plan;

  // Form completion. Filling alone can save (change handlers, autosave), so a
  // dry run skips it entirely.
  if (kind === 'submit-form') {
    if (!plan.form || cfg.guardrails.dryRun) return { kind: 'scroll' };
    const unsafe = formIsUnsafe(plan.form, cfg);
    if (unsafe) {
      recorder.add(
        'guardrail',
        `skipped form (${unsafe}): ${plan.form.submit?.name || plan.form.formKey}`,
        {
          severity: 'info',
        },
      );
      return { kind: 'scroll' };
    }
    return plan;
  }

  const { destructive } = cfg.guardrails;
  if (el && destructive.enabled && !destructive.allow) {
    const c = classifyControl(el, destructive.extraVerbs, compileRegexes(destructive.safeNames));
    if (c.block && MUTATING.has(kind)) {
      recorder.add(
        'guardrail',
        `skipped destructive control (${c.reason}): ${el.name || el.selector}`,
        {
          severity: 'info',
        },
      );
      return { kind: 'hover', el };
    }
  }

  // A link into a path the user blocked. The fence stops a real navigation
  // there, but not a hash-router or pushState route.
  const blockedPaths = combineRegexes(compileRegexes(navigationBlockedPatterns(cfg.guardrails)));
  if (el?.href && blockedPaths && MUTATING.has(kind)) {
    let dest: URL | undefined;
    try {
      dest = new URL(el.href, cfg.target);
    } catch {
      dest = undefined;
    }
    if (dest && pathGuardReason(dest, { blocked: blockedPaths, include: [], exclude: [] })) {
      recorder.add('guardrail', `skipped link into a blocked path: ${el.href}`, {
        severity: 'info',
      });
      return { kind: 'hover', el };
    }
  }

  if (cfg.guardrails.dryRun && MUTATING.has(kind)) {
    // In read-only mode, only allow navigating same-origin GET links via click.
    // The href must be a real navigation: `javascript:doThing()` / `#` /
    // `mailto:` anchors run script or side-effects, not a GET.
    const href = el?.href?.trim() ?? '';
    const isNavLink =
      kind === 'click' &&
      el?.tag === 'a' &&
      !!href &&
      !/^(?:javascript:|#|mailto:|tel:)/i.test(href);
    if (!isNavLink) return el ? { kind: 'hover', el } : { kind: 'scroll' };
  }

  return plan;
}

type SubmitActivation = 'implicit-enter' | 'enter' | 'submit-control';

/** Runs in the page to find the form and submitter an action would activate. */
function submitInfo(start: Element | null, activation: SubmitActivation) {
  let el = start;
  if (activation !== 'submit-control') {
    for (let hops = 0; el && hops < 10; hops++) {
      const inner =
        el.tagName === 'IFRAME'
          ? (el as HTMLIFrameElement).contentDocument?.activeElement
          : el.shadowRoot?.activeElement;
      if (!inner || inner === el) break;
      el = inner;
    }
  }
  const isSubmitControl = (control: Element): control is HTMLButtonElement | HTMLInputElement =>
    (control.tagName === 'BUTTON' && (control as HTMLButtonElement).type === 'submit') ||
    (control.tagName === 'INPUT' &&
      ['submit', 'image'].includes((control as HTMLInputElement).type));

  const control = activation === 'implicit-enter' ? null : el?.closest('button, input');
  const directSubmitter = control && isSubmitControl(control) ? control : null;
  let form = directSubmitter?.form;
  if (!directSubmitter && activation !== 'submit-control') {
    const input = el as HTMLInputElement | null;
    const canSubmitFromInput =
      input?.tagName === 'INPUT' && !['button', 'submit', 'reset', 'image'].includes(input.type);
    if (canSubmitFromInput) form = input.form;
  }
  if (!form) return null;
  const submitter = directSubmitter ?? Array.from(form.elements).find(isSubmitControl);
  const label = (e: Element): string =>
    (
      e.getAttribute('aria-label') ||
      e.getAttribute('title') ||
      e.textContent ||
      (e as HTMLInputElement).value ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  return {
    direct: directSubmitter !== null,
    hasPassword: !!form.querySelector('input[type=password]'),
    hasCardField: !!form.querySelector('input[autocomplete*="cc-"]'),
    submitter: submitter
      ? {
          tag: submitter.tagName.toLowerCase(),
          type: submitter.type,
          name: label(submitter),
          formAction: submitter.getAttribute('formaction') || form.getAttribute('action') || '',
          formMethod: (
            submitter.getAttribute('formmethod') ||
            form.getAttribute('method') ||
            ''
          ).toUpperCase(),
        }
      : null,
  };
}

/**
 * Enter in a form field submits the form through its default button (the first
 * submit button in tree order), a control the gate never classified. Returns
 * why that submission would be unsafe, or null when Enter is fine. `target`
 * null means the page's focused element.
 */
export function implicitSubmitRisk(
  ctx: ActionContext,
  target: Locator | null,
): Promise<string | null> {
  return submitRisk(ctx, target, 'implicit-enter');
}

async function submitRisk(
  ctx: ActionContext,
  target: Locator | null,
  activation: SubmitActivation,
): Promise<string | null> {
  const timeout = ctx.cfg.budget.interactionTimeoutMs;
  let info: ReturnType<typeof submitInfo>;
  try {
    info = target
      ? await target.evaluate(submitInfo, activation, { timeout })
      : await (
          await ctx.page.evaluateHandle(() => document.activeElement)
        ).evaluate(submitInfo, activation);
  } catch {
    return 'could not inspect the form';
  }
  if (!info) return null;
  if (info.hasCardField) return 'payment form';
  if (info.hasPassword && !ctx.cfg.explore.forms.submitAuthForms) return 'auth form';
  const { destructive } = ctx.cfg.guardrails;
  if (info.submitter && destructive.enabled && !destructive.allow) {
    const verdict = classifyControl(
      {
        ...info.submitter,
        fp: '',
        structuralFp: '',
        role: null,
        editable: false,
        path: '',
        selector: '',
      },
      destructive.extraVerbs,
      compileRegexes(destructive.safeNames),
    );
    if (verdict.block) {
      const submit = info.direct ? 'submit' : 'default submit';
      return `${submit} is destructive, ${verdict.reason}`;
    }
  }
  return null;
}

function comboboxPopupSelector(control: Element): string {
  const controlledIds = control.getAttribute('aria-controls') || control.getAttribute('aria-owns');
  return (controlledIds ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => `#${CSS.escape(id)}`)
    .join(', ');
}

export async function executeAction(ctx: ActionContext, plan: Plan): Promise<ActionResult> {
  const { page, rng, cfg } = ctx;

  // Create-flow: fill the form with valid data and submit it (own timeouts).
  if (plan.kind === 'submit-form' && plan.form) {
    const r = await fillAndSubmit(ctx, plan.form);
    return {
      kind: 'submit-form',
      target: plan.form.submit?.name || undefined,
      value: `${r.fieldsFilled} fields${r.submitted ? ' → created' : r.abandoned ? ' (skipped)' : ' (rejected)'}`,
      navigated: r.navigated,
      submitted: r.submitted,
      fieldsFilled: r.fieldsFilled,
      retries: r.retries,
      formKey: plan.form.formKey,
    };
  }

  const opTimeout = cfg.budget.interactionTimeoutMs;
  const viewportOnly = cfg.explore.viewportOnly;
  const pointer = { timeout: opTimeout, scroll: viewportOnly ? 'none' : 'auto' } as const;
  // A click can start loading a new page before the current controls disappear.
  // Only viewportOnly waits for that navigation before planning another action.
  const clickOptions = { ...pointer, noWaitAfter: viewportOnly ? false : true };
  const hoverAndCheckOptions = viewportOnly
    ? { ...pointer, force: false }
    : { ...pointer, force: true };
  const urlBefore = page.url();
  const result: ActionResult = {
    kind: plan.kind,
    navigated: false,
    target: plan.el?.name || undefined,
    selector: plan.el?.selector,
    fp: plan.el?.fp,
  };

  const root = controlRoot(page, plan.el, viewportOnly);
  if (!root) {
    result.value = 'skipped: target frame is no longer available';
    return result;
  }
  const loc = plan.el ? root.locator(controlSelector(plan.el, viewportOnly)).first() : null;
  const expectedSelector = plan.el?.actionSelector;

  await withDeadline(
    (async () => {
      const targetIsUnreachable =
        viewportOnly && loc !== null && !(await isControlVisible(loc, opTimeout, expectedSelector));
      if (targetIsUnreachable) {
        result.value = 'skipped: control is hidden, inert or outside the viewport';
        return;
      }
      // Direct clicks bypass the form-completion guard. Only viewportOnly checks
      // the live form before allowing a click on a native submit control.
      const isClick = plan.kind === 'click' || plan.kind === 'dblclick';
      if (viewportOnly && loc && isClick) {
        const risk = await submitRisk(ctx, loc, 'submit-control');
        if (risk) {
          ctx.recorder.add('guardrail', `skipped submit (${risk}): ${plan.el?.name || ''}`, {
            severity: 'info',
          });
          result.value = `skipped: ${risk}`;
          return;
        }
      }
      switch (plan.kind) {
        case 'click':
          if (loc) await loc.click({ ...clickOptions, force: false });
          break;
        case 'dblclick':
          if (!loc) break;
          if (viewportOnly) {
            // Playwright's dblclick returns before navigation. A two-click
            // pointer action can wait for the navigation it starts.
            await loc.click({ ...clickOptions, clickCount: 2 });
            break;
          }
          await loc.dblclick({ ...pointer, noWaitAfter: true });
          break;
        case 'hover':
          if (loc) await loc.hover(hoverAndCheckOptions);
          break;
        case 'type':
          if (loc) {
            // A read-only field otherwise produces a driver timeout. Only
            // viewportOnly skips a control that becomes read-only after discovery.
            const canNoLongerType = viewportOnly && !(await loc.isEditable({ timeout: opTimeout }));
            if (canNoLongerType) {
              result.value = 'skipped: control is not editable';
              break;
            }
            let text: string;
            const isNumberInput = plan.el?.tag === 'input' && plan.el.type === 'number';
            if (!cfg.explore.fuzzInputs) {
              // The plain-text seed is invalid for a number input. Only
              // viewportOnly uses a numeric seed here with fuzzing disabled.
              text = viewportOnly && isNumberInput ? String(ctx.step) : `buttonmash ${ctx.step}`;
            } else if (isNumberInput) {
              // A number input refuses non-numeric text outright.
              text = numericFuzzValue(rng);
            } else {
              const fv = fuzzValue(rng, ctx.runId, ctx.step);
              if (fv.probe) addCanary(ctx.state, fv.canary);
              text = fv.value;
            }
            result.value = text.length > 60 ? `${text.slice(0, 57)}…` : text;
            if (plan.el?.editable) {
              // Let a failed click throw: a covered editor then gets skipped by
              // the runner instead of typed into through the layer on top.
              await loc.click(pointer);
              // The click handler can blur or move the editor before typing starts.
              // Only viewportOnly rechecks focus and visibility here.
              const shouldSkipEditor =
                viewportOnly && !(await isFocusedAndVisible(loc, opTimeout, expectedSelector));
              if (shouldSkipEditor) {
                result.value = 'skipped: editor lost focus or is no longer reachable';
                break;
              }
              await loc.pressSequentially(text.slice(0, 2000), { timeout: opTimeout });
            } else {
              await loc.fill(text.slice(0, 2000), { timeout: opTimeout });
            }
          }
          break;
        case 'key': {
          const viewportTargetIsUnfocused =
            viewportOnly && !(await isFocusedControl(loc, opTimeout));
          if (viewportTargetIsUnfocused) {
            result.value = 'skipped: target not focused';
            break;
          }
          const key = rng.pick(FUZZ_KEYS);
          const keyName = key === ' ' ? 'Space' : key;
          result.value = key;
          const canActivateSubmit = key === 'Enter' || key === ' ';
          const checkViewportSubmit = viewportOnly && canActivateSubmit;
          let risk: string | null = null;
          // Only viewportOnly guards direct keyboard activation of submit
          // controls. The original Enter guard covered implicit submission.
          if (checkViewportSubmit) {
            const activation = key === 'Enter' ? 'enter' : 'submit-control';
            risk = await submitRisk(ctx, loc, activation);
          } else if (key === 'Enter') {
            risk = await implicitSubmitRisk(ctx, loc);
          }
          if (risk) {
            ctx.recorder.add(
              'guardrail',
              `skipped ${keyName} (${risk}): ${plan.el?.name || plan.el?.selector || 'focused field'}`,
              { severity: 'info' },
            );
            result.value = `${keyName} (skipped: ${risk})`;
            break;
          }
          if (checkViewportSubmit) {
            const targetIsStillVisible =
              loc !== null && (await isControlVisible(loc, opTimeout, expectedSelector));
            if (!targetIsStillVisible) {
              result.value = `${keyName} (skipped: control is no longer reachable)`;
              break;
            }
            if (!(await isFocusedControl(loc, opTimeout))) {
              result.value = `${keyName} (skipped: target not focused)`;
              break;
            }
            // Playwright's page keyboard can return while a form is still
            // navigating. Wait without giving up the existing focus guard.
            await pressViewportKey(page, key, opTimeout);
            break;
          }
          const usePageKeyboard = viewportOnly || loc === null;
          if (usePageKeyboard) await page.keyboard.press(key);
          else await loc.press(key, { timeout: opTimeout, noWaitAfter: true });
          break;
        }
        case 'select':
          if (loc) {
            const count = await loc.locator('option').count();
            if (count > 0) {
              // Native <select>.
              const idx = rng.int(count);
              result.value = `option#${idx}`;
              await loc.selectOption({ index: idx }, { timeout: opTimeout }).catch(() => {});
            } else {
              // A page-wide option search can pick an unrelated menu item.
              // Only viewportOnly scopes the search to the combobox's frame and declared popup.
              const menuRoot = viewportOnly ? root : page;
              await loc.click(pointer);
              const popupSelector = viewportOnly
                ? await loc
                    .evaluate(comboboxPopupSelector, undefined, { timeout: opTimeout })
                    .catch(() => null)
                : '';
              if (popupSelector === null) {
                result.value = 'skipped: combobox is no longer available';
                break;
              }
              const optionRoot = popupSelector ? menuRoot.locator(popupSelector) : menuRoot;
              const options = optionRoot.locator(
                '[role="option"]:visible, [role="menuitemradio"]:visible',
              );
              const oc = await options.count().catch(() => 0);
              if (oc > 0) {
                const idx = rng.int(oc);
                result.value = `combobox option#${idx}`;
                const option = options.nth(idx);
                const optionIsUnreachable =
                  viewportOnly && !(await isControlVisible(option, opTimeout));
                if (optionIsUnreachable) {
                  result.value += ' (skipped: option is hidden, inert or outside the viewport)';
                  break;
                }
                await option.click(pointer).catch(() => {});
              }
            }
          }
          break;
        case 'check':
          if (loc) {
            const checked = rng.bool();
            result.value = String(checked);
            // Forced so custom checkboxes (input hidden under its label) work;
            // the hit test keeps the forced click off anything lying on top.
            if (hoverAndCheckOptions.force)
              await assertUncovered(loc, plan.el?.name || 'checkbox', opTimeout);
            await loc.setChecked(checked, hoverAndCheckOptions).catch(() => {});
          }
          break;
        case 'scroll':
          if (viewportOnly) {
            const viewport = page.viewportSize();
            if (viewport) {
              const x = rng.intBetween(0, viewport.width - 1);
              const y = rng.intBetween(0, viewport.height - 1);
              await page.mouse.move(x, y);
            }
          }
          await page.mouse.wheel(0, rng.intBetween(-600, 1400));
          break;
        case 'resize': {
          const vp = rng.pick([
            { width: 320, height: 568 },
            { width: 768, height: 1024 },
            { width: 1024, height: 768 },
            { width: 1440, height: 900 },
            { width: 1920, height: 1080 },
          ]);
          result.value = `${vp.width}x${vp.height}`;
          await page.setViewportSize(vp);
          break;
        }
        case 'back':
          await page.goBack({ timeout: opTimeout }).catch(() => {});
          break;
        case 'forward':
          await page.goForward({ timeout: opTimeout }).catch(() => {});
          break;
      }
    })(),
    cfg.budget.actionTimeoutMs + 5_000,
    `action:${plan.kind}`,
  ).catch(async (error: unknown) => {
    // A previous scroll can move the control after the viewport hit test.
    // Only viewportOnly treats a confirmed off-screen timeout as a skip.
    const timedOutOutsideViewport =
      viewportOnly &&
      loc !== null &&
      error instanceof errors.TimeoutError &&
      error.message.includes('element is outside of the viewport');
    if (!timedOutOutsideViewport) throw error;
    const stillReachable = await isControlVisible(loc, opTimeout, expectedSelector).catch(
      () => true,
    );
    if (stillReachable) throw error;
    result.value = 'skipped: control moved outside the viewport';
  });

  result.navigated = normalizeUrl(urlBefore) !== normalizeUrl(page.url());
  return result;
}
