/**
 * Complete one create-flow as a single macro-action: fill a form's fields with
 * valid data, click its SAFE submit, verify, and repair-and-resubmit on
 * validation failure. Safety is enforced here AND at gate time: payment/auth
 * forms and destructive submits are never submitted.
 */
import type { Locator } from 'playwright';

import type { ResolvedConfig } from '../config/load';
import { normalizeUrl } from '../core/hash';
import { compileRegexes } from '../core/regex';
import type { ElementDescriptor, FieldDescriptor, FormDescriptor } from '../core/types';
import { classifyControl } from '../guardrails/destructive';
import { addCanary } from '../detectors/page-checks';
import type { ActionContext } from './actions';
import { controlRoot, controlSelector } from './discover';
import { valueForField } from './field-values';
import { assertUncovered } from './hit-test';
import { isControlVisible, isFocusedAndVisible } from './viewport-input';

export interface FormResult {
  submitted: boolean;
  abandoned: boolean;
  navigated: boolean;
  fieldsFilled: number;
  retries: number;
  reason?: string;
}

/** True if this form must never be submitted (re-checked from gatePlan too). */
export function formIsUnsafe(form: FormDescriptor, cfg: ResolvedConfig): string | null {
  if (form.hasLivePaymentField) return 'payment field present';
  if (form.isAuthForm && !cfg.explore.forms.submitAuthForms) return 'auth/login form';
  const { extraVerbs, safeNames } = cfg.guardrails.destructive;
  if (form.submit && classifyControl(form.submit, extraVerbs, compileRegexes(safeNames)).block) {
    return 'destructive submit control';
  }
  return null;
}

async function fillField(
  ctx: ActionContext,
  field: FieldDescriptor,
  attempt: number,
): Promise<boolean> {
  const { page, cfg } = ctx;
  const t = cfg.budget.interactionTimeoutMs;
  const viewportOnly = cfg.explore.viewportOnly;
  const pointer = { timeout: t, scroll: viewportOnly ? 'none' : 'auto' } as const;
  const fieldWasUnavailable = viewportOnly && (field.inViewport === false || field.readOnly);
  if (fieldWasUnavailable) return false;
  const root = controlRoot(page, field, viewportOnly);
  if (!root) return false;
  const loc = root.locator(controlSelector(field, viewportOnly)).first();
  const v = valueForField(ctx.runId, field, attempt);
  try {
    const fieldIsUnreachable =
      viewportOnly && !(await isControlVisible(loc, t, field.actionSelector));
    if (fieldIsUnreachable) return false;
    switch (field.kind) {
      case 'file':
        return false; // never upload
      case 'checkbox':
      case 'radio': {
        const checkOptions = viewportOnly
          ? { ...pointer, force: false }
          : { ...pointer, force: true };
        if (checkOptions.force)
          await assertUncovered(loc, field.label || field.name || field.kind, t);
        await loc.setChecked(field.kind === 'radio' ? true : !!v.checked, checkOptions);
        break;
      }
      case 'select': {
        if (!v.value) return false;
        const selectedByValue = await loc
          .selectOption({ value: v.value }, { timeout: t })
          .catch(() => null);
        if (selectedByValue !== null) break;
        // The select can move or become covered while Playwright waits for the value.
        // Only viewportOnly checks visibility again before retrying by label and
        // counts the field as filled only if that retry succeeds.
        const selectIsUnreachable =
          viewportOnly && !(await isControlVisible(loc, t, field.actionSelector));
        if (selectIsUnreachable) return false;
        const selectedByLabel = await loc
          .selectOption({ label: v.value }, { timeout: t })
          .catch(() => null);
        if (viewportOnly && selectedByLabel === null) return false;
        break;
      }
      case 'contenteditable': {
        await loc.click(pointer);
        // The click handler can blur or move the editor. The pre-typing check
        // is scoped to viewportOnly.
        const shouldSkipEditor =
          viewportOnly && !(await isFocusedAndVisible(loc, t, field.actionSelector));
        if (shouldSkipEditor) return false;
        await loc.pressSequentially(v.value.slice(0, 500), { timeout: t });
        break;
      }
      default:
        if (viewportOnly && !(await loc.isEditable({ timeout: t }))) return false;
        await loc.fill(v.value.slice(0, 2000), { timeout: t });
    }
    if (v.canary) addCanary(ctx.state, v.canary);
    return true;
  } catch {
    return false;
  }
}

/**
 * Count fields still invalid after a submit (the post-submit oracle), each read
 * in its own frame and shadow root. A field that is gone counts as valid (the
 * form was likely submitted); null means the page could not be read, so the
 * submit is not counted as a success.
 */
async function invalidCount(
  ctx: ActionContext,
  form: FormDescriptor,
  submit: Locator,
): Promise<number | null> {
  let nativeFormIsInvalid: boolean | null = null;
  // Checking discovered fields alone can miss hidden required fields or count
  // native errors the submitter bypassed. Only viewportOnly checks the submitter
  // and the enclosing form together here.
  const canCheckNativeForm =
    ctx.cfg.explore.viewportOnly &&
    form.submit?.isSubmit === true &&
    (await submit.count().catch(() => 0)) > 0;
  if (canCheckNativeForm) {
    nativeFormIsInvalid = await submit
      .evaluate(
        (el: HTMLButtonElement | HTMLInputElement) => {
          const owner = el.form;
          if (!owner) return null;
          const skipsNativeValidation = el.formNoValidate || owner.noValidate;
          return !skipsNativeValidation && owner.matches(':invalid');
        },
        undefined,
        { timeout: 2_000 },
      )
      .catch(() => null);
    if (nativeFormIsInvalid) return 1;
  }

  const checkNativeFieldValidity = nativeFormIsInvalid === null;
  let n = 0;
  for (const f of form.fields) {
    const root = controlRoot(ctx.page, f, ctx.cfg.explore.viewportOnly);
    if (!root) continue;
    const loc = root.locator(controlSelector(f, ctx.cfg.explore.viewportOnly)).first();
    try {
      if ((await loc.count()) === 0) continue;
      const invalid = await loc.evaluate(
        (el, checkNativeField) => {
          const field = el as HTMLElement & { validity?: ValidityState };
          const markedInvalidByApp = field.getAttribute('aria-invalid') === 'true';
          if (markedInvalidByApp) return true;
          return checkNativeField && field.validity?.valid === false;
        },
        checkNativeFieldValidity,
        { timeout: 2_000 },
      );
      if (invalid) n++;
    } catch {
      return null;
    }
  }
  return n;
}

/**
 * Pin the classified submit control before filling can shift its selector.
 * Viewport-only mode reuses the marker from discovery, so a replacement that
 * appears before filling cannot be pinned. Returns null when the control is gone.
 */
async function pinSubmit(ctx: ActionContext, submit: ElementDescriptor): Promise<Locator | null> {
  const mark = `${ctx.runId}-${ctx.step}`;
  const { viewportOnly } = ctx.cfg.explore;
  const timeout = ctx.cfg.budget.interactionTimeoutMs;
  const root = controlRoot(ctx.page, submit, viewportOnly);
  if (!root) return null;
  const loc = root.locator(controlSelector(submit, viewportOnly)).first();
  if (viewportOnly && submit.actionSelector) {
    const visible = await isControlVisible(loc, timeout, submit.actionSelector).catch(() => false);
    return visible ? loc : null;
  }
  const tag = await loc
    .evaluate(
      (el, value) => {
        el.setAttribute('data-bm-submit', value);
        return el.tagName.toLowerCase();
      },
      mark,
      { timeout },
    )
    .catch(() => null);
  if (tag !== submit.tag) return null;
  return root.locator(`[data-bm-submit="${mark}"]`).first();
}

async function submitThroughPinnedControl(
  submit: Locator,
  timeout: number,
  viewportOnly: boolean,
  expectedSelector?: string,
): Promise<boolean> {
  if (viewportOnly) {
    const visible = await isControlVisible(submit, timeout, expectedSelector).catch(() => false);
    if (!visible) return false;
  }

  // A submit click can return before navigation, leaving the success check on
  // the old page. Only viewportOnly waits for navigation started by the click.
  const clickOptions = viewportOnly
    ? ({ noWaitAfter: false, scroll: 'none' } as const)
    : ({ noWaitAfter: true, scroll: 'auto' } as const);
  const clicked = await submit
    .click({ timeout, ...clickOptions })
    .then(() => true)
    .catch(() => false);
  if (clicked) return true;
  if (viewportOnly) return false;

  return submit
    .evaluate(
      (el) => {
        const button = el as HTMLButtonElement;
        if (!button.form || button.type !== 'submit') return false;
        button.form.requestSubmit(button);
        return true;
      },
      undefined,
      { timeout },
    )
    .catch(() => false);
}

export async function fillAndSubmit(ctx: ActionContext, form: FormDescriptor): Promise<FormResult> {
  const { page, rng, cfg } = ctx;
  const opts = cfg.explore.forms;
  const result: FormResult = {
    submitted: false,
    abandoned: false,
    navigated: false,
    fieldsFilled: 0,
    retries: 0,
  };

  const unsafe = formIsUnsafe(form, cfg);
  if (unsafe) {
    ctx.recorder.add(
      'guardrail',
      `skipped form (${unsafe}): ${form.submit?.name || form.formKey}`,
      {
        severity: 'info',
      },
    );
    result.abandoned = true;
    result.reason = unsafe;
    return result;
  }

  // Filling alone can save (change handlers, autosave), so a dry run stops here.
  if (cfg.guardrails.dryRun) {
    result.abandoned = true;
    result.reason = 'dry run';
    return result;
  }

  // Fields to fill: all required + a seeded fraction of optional.
  const fields = [...form.fields]
    .filter((f) => ctx.reachableFormControls?.has(f.fp) ?? true)
    .filter((f) => f.kind !== 'file' || !opts.skipFileUploads)
    .sort((a, b) => (a.required === b.required ? a.fp.localeCompare(b.fp) : a.required ? -1 : 1));

  const submit = form.submit && opts.submit ? await pinSubmit(ctx, form.submit) : null;
  if (opts.submit && !submit) {
    result.abandoned = true;
    result.reason = 'submit control changed before filling';
    return result;
  }

  const urlBefore = page.url();
  const maxAttempts = opts.maxRetries + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    result.retries = attempt;
    let filled = 0;
    for (const f of fields) {
      if (!f.required && !rng.bool(opts.fillOptionalProbability) && attempt === 0) continue;
      if (await fillField(ctx, f, attempt)) filled++;
    }
    result.fieldsFilled = filled;

    if (!submit) {
      result.abandoned = true;
      result.reason = 'submit disabled';
      return result;
    }

    const submitStarted = await submitThroughPinnedControl(
      submit,
      cfg.budget.interactionTimeoutMs,
      cfg.explore.viewportOnly,
      form.submit?.actionSelector,
    );
    if (!submitStarted) {
      result.abandoned = true;
      result.reason = 'submit control not reachable';
      return result;
    }

    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => {});
    result.navigated = normalizeUrl(urlBefore) !== normalizeUrl(page.url());
    if (result.navigated) {
      result.submitted = true;
      return result;
    }
    const invalid = await invalidCount(ctx, form, submit);
    if (invalid === null) {
      result.reason = 'could not read the form after submitting';
      return result;
    }
    if (invalid === 0) {
      result.submitted = true;
      return result;
    }
    const skipBlankSubmitRetry = cfg.explore.viewportOnly && filled === 0;
    if (skipBlankSubmitRetry) break;
  }

  ctx.recorder.add(
    'form-validation',
    `form not accepted after ${result.retries + 1} attempts: ${form.submit?.name || form.formKey}`,
    {
      severity: 'low',
    },
  );
  result.reason = 'validation failed';
  return result;
}
