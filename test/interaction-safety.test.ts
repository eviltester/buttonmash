/**
 * Real-browser checks that an action lands on the control the guardrails
 * classified, and nothing else: implicit form submission, covered controls,
 * nth-child selectors that drift while a form is filled, and same-URL iframes.
 */
import { createServer, type Server } from 'node:http';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';

import { loadConfig } from '../src/config/load';
import { Rng } from '../src/core/rng';
import { SignalRecorder } from '../src/detectors/recorder';
import { classifyControl } from '../src/guardrails/destructive';
import {
  executeAction,
  gatePlan,
  implicitSubmitRisk,
  type ActionContext,
} from '../src/explorer/actions';
import { discoverElements, locate } from '../src/explorer/discover';
import { fillAndSubmit } from '../src/explorer/form-runner';
import { groupForms } from '../src/explorer/forms';
import { CoveredControlError } from '../src/explorer/hit-test';

const LOG = '<script>window.__log = []; window.log = (m) => window.__log.push(m);</script>';

const PAGES: Record<string, string> = {
  '/enter-delete':
    '<form action="/api/delete-account" method="post">' +
    '<input id="reason" placeholder="Reason (optional)"><button>Delete account</button></form>',
  '/enter-search':
    '<form action="/search"><input id="q" placeholder="Search"><button>Search</button></form>',
  '/enter-login':
    '<form action="/session" method="post"><input id="user" placeholder="Email">' +
    '<input type="password" id="pw"><button>Continue</button></form>',
  '/covered-checkbox':
    '<table><tr><td><input type="checkbox" id="row" aria-label="Select row"></td></tr></table>' +
    '<div role="dialog" style="position:fixed;inset:0;z-index:10;background:#fff">' +
    '<button style="width:100%;height:100%" onclick="log(\'DELETED ALL\')">Delete all invoices</button></div>',
  '/custom-checkbox':
    '<label><input type="checkbox" id="terms" style="position:absolute;width:1px;height:1px;' +
    'overflow:hidden;clip:rect(0 0 0 0)"><span style="display:inline-block;width:20px;height:20px;' +
    'border:1px solid">.</span> Accept terms</label>',
  '/default-button':
    '<form onsubmit="event.preventDefault(); log(\'submitted via \' + event.submitter.textContent)">' +
    '<input name="title" placeholder="Title" required>' +
    '<button name="op" value="delete">Delete</button><button name="op" value="save">Save</button></form>' +
    '<div style="position:fixed;inset:0;z-index:10;background:#eee">cookie banner</div>',
  '/stale-submit':
    '<form onsubmit="event.preventDefault(); log(\'submitted via \' + event.submitter.textContent)">' +
    '<input name="title" placeholder="Title" required oninput="markDirty()">' +
    '<div id="footer"><button type="button" onclick="log(\'DELETED\')">Delete project</button>' +
    '<button type="submit">Save</button></div></form>' +
    "<script>function markDirty(){if(document.getElementById('dirty'))return;" +
    "const s=document.createElement('span');s.id='dirty';s.textContent='Unsaved changes';" +
    "document.getElementById('footer').prepend(s);}</script>",
  '/frames': '<iframe name="a" src="/widget"></iframe><iframe name="b" src="/widget"></iframe>',
  '/widget':
    "<script>const b=document.createElement('button');" +
    "b.textContent=name==='a'?'Delete workspace':'Rename workspace';" +
    'b.onclick=()=>parent.log(b.textContent);' +
    "addEventListener('DOMContentLoaded',()=>document.body.append(b));</script>",
  '/text-input': '<input id="title" placeholder="Title"><input id="qty" type="number">',
  '/viewport':
    '<button onclick="log(\'top\')">At the top</button>' +
    '<div style="position:relative;width:240px"><button>Covered button</button>' +
    '<span style="position:absolute;inset:0;background:white"></span></div>' +
    '<div style="height:150vh"></div><button onclick="log(\'bottom\')">Below the fold</button>',
  '/viewport-submit':
    '<form onsubmit="event.preventDefault(); log(\'submitted\')">' +
    // Translate Save so the focused input stays in place. A top margin on Save
    // shifts the whole line and makes Firefox scroll the input back into view.
    "<input required onclick=\"log('clicked input')\" oninput=\"document.getElementById('save').style.transform='translateY(150vh)'\">" +
    '<button id="save">Save</button></form>',
  '/viewport-select':
    '<div style="height:150vh"></div><select aria-label="Choose a value">' +
    '<option value="first">First</option><option value="second">Second</option></select>',
  '/viewport-form-select':
    '<form novalidate onsubmit="event.preventDefault(); log(\'submitted\')">' +
    '<select name="category" required><option value="original">Original</option></select>' +
    '<button>Save</button></form>',
  '/viewport-replaced-controls':
    '<form novalidate onsubmit="event.preventDefault(); log(\'submitted\')">' +
    '<input id="title" name="title" required><button>Save</button></form>',
  '/viewport-frame':
    '<iframe style="display:block;width:400px" src="/viewport-frame-fields"></iframe>' +
    '<div id="cover" style="position:fixed;z-index:1;top:0;left:0;width:260px;height:120px"></div>',
  '/viewport-frame-fields':
    '<input placeholder="Frame field"><select aria-label="Frame select">' +
    '<option>First</option><option>Second</option></select>' +
    '<button style="position:absolute;left:280px;top:8px" onclick="parent.log(\'frame click\')">Available</button>',
  '/viewport-menu':
    '<div role="option" onclick="log(\'other page option\')">Other page option</div>' +
    '<iframe src="/viewport-menu-fields"></iframe>',
  '/viewport-menu-fields':
    '<div role="option" onclick="parent.log(\'other frame option\')">Other frame option</div>' +
    "<button role=\"combobox\" onclick=\"this.setAttribute('aria-controls', 'choices'); " +
    "document.getElementById('choices').hidden=false\">Choose a value</button>" +
    '<div id="choices" role="listbox" hidden>' +
    '<div role="option" onclick="parent.log(\'chosen\')">Choice</div></div>',
  '/viewport-removed-frame':
    '<form onsubmit="event.preventDefault(); log(\'parent submitted\')">' +
    '<input id="title" oninput="log(\'parent field filled\')">' +
    '<button id="save">Parent Save</button></form>' +
    '<iframe src="/viewport-removed-frame-fields"></iframe>' +
    '<iframe src="/viewport-removed-frame-fields"></iframe>',
  '/viewport-removed-frame-fields':
    '<form onsubmit="event.preventDefault(); parent.log(\'frame submitted\')">' +
    '<input id="title" name="title" required oninput="parent.log(\'frame field filled\')">' +
    '<button id="save">Save</button></form>',
  '/viewport-editor':
    '<form onsubmit="event.preventDefault(); log(\'submitted\')">' +
    '<div id="editor" contenteditable aria-label="Editor" aria-required="true" style="height:30px" ' +
    'onclick="this.blur(); this.style.marginTop=\'150vh\'"></div><button>Save</button></form>',
  '/viewport-readonly':
    '<form onsubmit="event.preventDefault(); log(\'submitted\')">' +
    '<input name="code" required readonly value="Existing value">' +
    '<input name="title" required><button>Save</button></form>',
  '/viewport-optional':
    '<form onsubmit="event.preventDefault(); log(\'submitted\')">' +
    '<input id="notes" name="notes"><button>Save</button></form>',
  '/viewport-hidden-required':
    '<form onsubmit="event.preventDefault(); log(\'submitted\')"><button>Save</button>' +
    '<div style="height:150vh"></div>' +
    '<input name="required" required style="display:none" oninvalid="log(\'invalid\')">' +
    '<input name="notes"></form>',
  '/formaction':
    '<form action="/save" method="post"><input name="n">' +
    '<button formaction="/account/delete" aria-label="x">x</button></form>',
  '/autosave':
    '<form><input name="title" placeholder="Title" required ' +
    'onchange="log(\'autosaved\')"><button>Create</button></form>',
  '/shadow-form':
    '<x-form></x-form><script>customElements.define("x-form",class extends HTMLElement{' +
    'connectedCallback(){const r=this.attachShadow({mode:"open"});' +
    'r.innerHTML=\'<form><input name="title" placeholder="Title" required><button>Create</button></form>\';' +
    'const f=r.querySelector("form");f.addEventListener("submit",(e)=>{e.preventDefault();' +
    'r.querySelector("input").setAttribute("aria-invalid","true");log("rejected");});}});</script>',
};

let server: Server;
let base: string;
let browser: Browser;
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    if (req.method !== 'GET') hits.push(`${req.method} ${path}`);
    const body = PAGES[path];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body ? `<!doctype html><meta charset="utf-8">${LOG}<body>${body}</body>` : 'no');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

async function open(path: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(base + path, { waitUntil: 'load' });
  return page;
}

async function context(
  page: Page,
  overrides: Record<string, unknown> = {},
  rng: Rng = new Rng('safety'),
): Promise<ActionContext> {
  const cfg = await loadConfig({
    ignoreConfigFile: true,
    overrides: { target: base, budget: { interactionTimeoutMs: 800 }, ...overrides },
  });
  return {
    page,
    rng,
    cfg,
    runId: 'safety',
    step: 1,
    state: { pendingCanaries: new Set(), seenBrokenImages: new Set() },
    recorder: new SignalRecorder(),
  };
}

const pageLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __log: string[] }).__log);

async function element(page: Page, name: string) {
  const found = (await discoverElements(page)).find((e) => e.name === name);
  if (!found) throw new Error(`no element named ${name}`);
  return found;
}

describe('Enter in a form field', () => {
  it('is refused when it would submit through a destructive or auth form', async () => {
    for (const [path, field] of [
      ['/enter-delete', '#reason'],
      ['/enter-login', '#user'],
    ] as const) {
      const page = await open(path);
      const ctx = await context(page);
      expect(await implicitSubmitRisk(ctx, page.locator(field))).not.toBeNull();
      await page.close();
    }
  });

  it('is allowed in an ordinary form', async () => {
    const page = await open('/enter-search');
    const ctx = await context(page);
    expect(await implicitSubmitRisk(ctx, page.locator('#q'))).toBeNull();
    await page.close();
  });

  it('is never pressed by the key action when it would submit the form', async () => {
    const page = await open('/enter-delete');
    const alwaysEnter = { pick: () => 'Enter' } as unknown as Rng;
    const ctx = await context(page, {}, alwaysEnter);
    const el = await element(page, 'Reason (optional)');
    const before = hits.length;
    const result = await executeAction(ctx, { kind: 'key', el });
    await page.waitForTimeout(300);
    expect(hits.slice(before)).toEqual([]);
    expect(result.value).toContain('skipped');
    await page.close();
  });
});

describe('checking a checkbox', () => {
  it('refuses when another element covers it, instead of clicking that element', async () => {
    const page = await open('/covered-checkbox');
    const ctx = await context(page);
    const el = await element(page, 'Select row');
    await expect(executeAction(ctx, { kind: 'check', el })).rejects.toBeInstanceOf(
      CoveredControlError,
    );
    expect(await pageLog(page)).toEqual([]);
    await page.close();
  });

  it('still works on a custom checkbox drawn by its label', async () => {
    const page = await open('/custom-checkbox');
    const ctx = await context(page, {}, { bool: () => true } as unknown as Rng);
    const el = (await discoverElements(page)).find((e) => e.selector === '#terms')!;
    await executeAction(ctx, { kind: 'check', el });
    expect(await page.locator('#terms').isChecked()).toBe(true);
    await page.close();
  });
});

describe('form completion', () => {
  it('never submits through the default button when the classified submit is covered', async () => {
    const page = await open('/default-button');
    const ctx = await context(page);
    const [form] = groupForms(await discoverElements(page));
    expect(form?.submit?.name).toBe('Save');
    await fillAndSubmit(ctx, form!);
    expect(await pageLog(page)).not.toContain('submitted via Delete');
    await page.close();
  });

  it('clicks the submit it classified even after filling shifts the DOM', async () => {
    const page = await open('/stale-submit');
    const ctx = await context(page);
    const [form] = groupForms(await discoverElements(page));
    expect(form?.submit?.name).toBe('Save');
    await fillAndSubmit(ctx, form!);
    const log = await pageLog(page);
    expect(log).not.toContain('DELETED');
    expect(log).toContain('submitted via Save');
    await page.close();
  });

  it('fills nothing in dry run, so change handlers never fire', async () => {
    const page = await open('/autosave');
    const ctx = await context(page, { guardrails: { dryRun: true } });
    const [form] = groupForms(await discoverElements(page));
    expect(gatePlan({ kind: 'submit-form', form }, ctx.cfg, ctx.recorder).kind).not.toBe(
      'submit-form',
    );
    const result = await fillAndSubmit(ctx, form!);
    expect(result.fieldsFilled).toBe(0);
    expect(await page.locator('input').inputValue()).toBe('');
    await page.close();
  });

  it('reads validation inside a shadow root, so a rejected form is not counted as created', async () => {
    const page = await open('/shadow-form');
    await page.waitForTimeout(200);
    const ctx = await context(page);
    const [form] = groupForms(await discoverElements(page));
    const result = await fillAndSubmit(ctx, form!);
    expect(await pageLog(page)).toContain('rejected');
    expect(result.submitted).toBe(false);
    await page.close();
  });
});

describe('discovery identity', () => {
  it('acts in the right frame when two iframes share a URL', async () => {
    const page = await open('/frames');
    await page.waitForTimeout(300);
    const rename = await element(page, 'Rename workspace');
    await locate(page, rename.selector, rename.frameUrl, rename.frameIndex).click();
    expect(await pageLog(page)).toEqual(['Rename workspace']);
    await page.close();
  });

  it('keeps a text field fingerprint when its value changes', async () => {
    const page = await open('/text-input');
    const before = await element(page, 'Title');
    await page.fill('#title', 'something typed');
    const after = (await discoverElements(page)).find((e) => e.selector === before.selector);
    expect(after?.fp).toBe(before.fp);
    await page.close();
  });

  it("classifies a button by its own formaction, which overrides the form's", async () => {
    const page = await open('/formaction');
    const button = await element(page, 'x');
    expect(button.formAction).toBe('/account/delete');
    expect(classifyControl(button).block).toBe(true);
    await page.close();
  });
});

describe('typing', () => {
  it('types numbers into number inputs without driver errors', async () => {
    const page = await open('/text-input');
    const qty = (await discoverElements(page)).find((e) => e.type === 'number')!;
    for (let step = 0; step < 12; step++) {
      const ctx = { ...(await context(page, {}, new Rng(`n${step}`))), step };
      await executeAction(ctx, { kind: 'type', el: qty });
    }
    await page.close();
  });

  it('types plain text when fuzzInputs is off', async () => {
    const page = await open('/text-input');
    const ctx = await context(page, { explore: { fuzzInputs: false } });
    const result = await executeAction(ctx, { kind: 'type', el: await element(page, 'Title') });
    expect(result.value).toMatch(/^[a-z0-9 ]+$/i);
    await page.close();
  });
});

describe('viewport-only exploration', () => {
  it.each([
    { kind: 'click' },
    { kind: 'dblclick' },
    { kind: 'key', key: 'Enter' },
    { kind: 'key', key: ' ' },
  ] as const)('guards an auth submit button activated by $kind $key', async ({ kind, key }) => {
    const page = await open('/enter-login');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } }, {
        pick: () => key,
      } as unknown as Rng);
      const el = await element(page, 'Continue');
      if (kind === 'key') await page.locator(el.selector).focus();

      const result = await executeAction(ctx, { kind, el });

      expect(result.value ?? '').toContain('skipped: auth form');
      expect(result.navigated).toBe(false);
    } finally {
      await page.close();
    }
  });

  it.each([
    { replacementKind: 'fresh node', copyAttributes: false },
    { replacementKind: 'cloned node', copyAttributes: true },
  ])('skips a replacement button created as a $replacementKind', async ({ copyAttributes }) => {
    const page = await open('/viewport-replaced-controls');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const [form] = groupForms(await discoverElements(page, true));
      await page.locator('button').evaluate((el, copy) => {
        const replacement = copy
          ? (el.cloneNode() as HTMLButtonElement)
          : document.createElement('button');
        replacement.textContent = 'Replacement';
        el.replaceWith(replacement);
      }, copyAttributes);

      const click = await executeAction(ctx, { kind: 'click', el: form?.submit });
      const completed = await fillAndSubmit(ctx, form!);
      expect(await pageLog(page)).toEqual([]);
      expect(await page.locator('#title').inputValue()).toBe('');
      expect(click.value).toMatch(/^skipped:/);
      expect(completed).toMatchObject({ abandoned: true, submitted: false, fieldsFilled: 0 });
    } finally {
      await page.close();
    }
  });

  it('submits through the original button without filling a replacement field', async () => {
    const page = await open('/viewport-replaced-controls');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const [form] = groupForms(await discoverElements(page, true));
      await page.locator('#title').evaluate((el) => {
        const replacement = document.createElement('input');
        replacement.id = el.id;
        el.replaceWith(replacement);
        replacement.after(document.createElement('span'));
      });

      expect(await fillAndSubmit(ctx, form!)).toMatchObject({ submitted: true, fieldsFilled: 0 });
      expect(await page.locator('#title').inputValue()).toBe('');
      expect(await pageLog(page)).toEqual(['submitted']);
    } finally {
      await page.close();
    }
  });

  it('skips a cloned submit button that appears while filling the form', async () => {
    const page = await open('/viewport-replaced-controls');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const [form] = groupForms(await discoverElements(page, true));
      await page.locator('#title').evaluate((el) => {
        el.addEventListener('input', () => {
          const button = document.querySelector('button')!;
          button.replaceWith(button.cloneNode(true));
        });
      });

      const completed = await fillAndSubmit(ctx, form!);
      expect(completed).toMatchObject({ abandoned: true, submitted: false, fieldsFilled: 1 });
      expect(await pageLog(page)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each([
    { remaining: 'with no iframe at its URL', keepAnotherFrame: false },
    { remaining: 'with another iframe at its URL', keepAnotherFrame: true },
  ])(
    'skips clicks and forms after the target iframe is removed $remaining',
    async ({ keepAnotherFrame }) => {
      const page = await open('/viewport-removed-frame');
      try {
        const ctx = await context(page, { explore: { viewportOnly: true } });
        const discovered = await discoverElements(page, true);
        const forms = groupForms(discovered);
        expect(forms).toHaveLength(3);
        const form = forms.find(
          ({ submit }) => submit?.frameUrl && submit.frameIndex === undefined,
        );
        expect(form?.submit?.inViewport).toBe(true);
        const frames = page.locator('iframe');
        if (keepAnotherFrame) await frames.first().evaluate((iframe) => iframe.remove());
        else await frames.evaluateAll((frames) => frames.forEach((iframe) => iframe.remove()));

        const click = await executeAction(ctx, { kind: 'click', el: form?.submit });
        const completed = await fillAndSubmit(ctx, form!);
        expect(await pageLog(page)).toEqual([]);
        expect(click.value).toMatch(/^skipped:/);
        expect(completed).toMatchObject({ abandoned: true, submitted: false, fieldsFilled: 0 });
      } finally {
        await page.close();
      }
    },
  );

  it('keeps the original iframe when the index of its URL changes', async () => {
    const page = await open('/frames');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const rename = (await discoverElements(page, true)).find(
        (el) => el.name === 'Rename workspace',
      );
      expect(rename?.frameIndex).toBe(1);
      await page.locator('iframe[name="a"]').evaluate((iframe) => iframe.remove());

      await executeAction(ctx, { kind: 'click', el: rename });
      expect(await pageLog(page)).toEqual(['Rename workspace']);
    } finally {
      await page.close();
    }
  });

  it('skips fields covered by a parent page overlay and uses them once uncovered', async () => {
    const page = await open('/viewport-frame');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true, fuzzInputs: false } }, {
        int: () => 1,
      } as unknown as Rng);
      const field = await element(page, 'Frame field');
      const select = await element(page, 'Frame select');
      const fieldLoc = locate(page, field.selector, field.frameUrl, field.frameIndex);
      const selectLoc = locate(page, select.selector, select.frameUrl, select.frameIndex);
      const discovered = await discoverElements(page, true);
      const available = discovered.find((el) => el.name === 'Available');
      expect(available?.inViewport).toBe(true);
      expect(discovered.find((el) => el.fp === field.fp)?.inViewport).toBe(false);
      expect(discovered.find((el) => el.fp === select.fp)?.inViewport).toBe(false);
      await executeAction(ctx, { kind: 'click', el: available });
      expect(await pageLog(page)).toEqual(['frame click']);

      expect((await executeAction(ctx, { kind: 'type', el: field })).value).toMatch(/^skipped:/);
      expect((await executeAction(ctx, { kind: 'select', el: select })).value).toMatch(/^skipped:/);
      expect(await fieldLoc.inputValue()).toBe('');
      expect(await selectLoc.inputValue()).toBe('First');

      await page.locator('#cover').evaluate((el) => el.remove());
      await executeAction(ctx, { kind: 'type', el: field });
      await executeAction(ctx, { kind: 'select', el: select });
      expect(await fieldLoc.inputValue()).toBe('buttonmash 1');
      expect(await selectLoc.inputValue()).toBe('Second');
    } finally {
      await page.close();
    }
  });

  it('skips an off-screen select and picks an option once it is in view', async () => {
    const page = await open('/viewport-select');
    try {
      const secondOption = { int: () => 1 } as unknown as Rng;
      const ctx = await context(page, { explore: { viewportOnly: true } }, secondOption);
      const el = await element(page, 'Choose a value');

      const skipped = await executeAction(ctx, { kind: 'select', el });
      expect(skipped.value).toBe('skipped: control is hidden, inert or outside the viewport');
      expect(await page.locator(el.selector).inputValue()).toBe('first');
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await executeAction(ctx, { kind: 'select', el });
      expect(await page.locator(el.selector).inputValue()).toBe('second');
    } finally {
      await page.close();
    }
  });

  it('selects only from the popup opened by a combobox inside an iframe', async () => {
    const page = await open('/viewport-menu');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } }, {
        int: () => 0,
      } as unknown as Rng);
      const combobox = await element(page, 'Choose a value');
      await executeAction(ctx, { kind: 'select', el: combobox });
      expect(await pageLog(page)).toEqual(['chosen']);
    } finally {
      await page.close();
    }
  });

  it.each([
    { movesOutOfView: true, fieldsFilled: 0, selectedValue: '' },
    { movesOutOfView: false, fieldsFilled: 1, selectedValue: 'replacement' },
  ])(
    'checks the form select before retrying by label when movesOutOfView is $movesOutOfView',
    async ({ movesOutOfView, fieldsFilled, selectedValue }) => {
      const page = await open('/viewport-form-select');
      try {
        const ctx = await context(page, { explore: { viewportOnly: true } });
        const [form] = groupForms(await discoverElements(page, true), ['save']);
        const select = page.locator('select');
        await select.evaluate((el, move) => {
          el.innerHTML =
            '<option value="">Choose</option><option value="replacement">original</option>';
          if (move) {
            setTimeout(() => {
              el.style.transform = 'translateY(150vh)';
            }, 200);
          }
        }, movesOutOfView);
        expect(await fillAndSubmit(ctx, form!)).toMatchObject({ submitted: true, fieldsFilled });
        expect(await select.inputValue()).toBe(selectedValue);
        expect(await pageLog(page)).toEqual(['submitted']);
      } finally {
        await page.close();
      }
    },
  );

  it('rejects covered and off-screen candidates and clicks after an explicit scroll', async () => {
    const page = await open('/viewport');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const bottom = await element(page, 'Below the fold');
      const discovered = await discoverElements(page, true);
      expect(discovered.filter((el) => el.inViewport).map((el) => el.name)).toEqual(['At the top']);
      const skipped = await executeAction(ctx, { kind: 'click', el: bottom });
      expect(skipped.value).toBe('skipped: control is hidden, inert or outside the viewport');
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await pageLog(page)).toEqual([]);

      await page.mouse.wheel(0, 2_000);
      await page.waitForFunction(() => window.scrollY > 0);
      expect(
        (await discoverElements(page, true)).find((el) => el.fp === bottom.fp)?.inViewport,
      ).toBe(true);
      await executeAction(ctx, { kind: 'click', el: bottom });
      expect(await pageLog(page)).toEqual(['bottom']);
    } finally {
      await page.close();
    }
  });

  it('fills a visible field without clicking it', async () => {
    const page = await open('/text-input');
    try {
      await page.locator('#title').evaluate((el) => {
        el.addEventListener('click', () => document.getElementById('qty')?.focus());
      });
      const ctx = await context(page, { explore: { viewportOnly: true, fuzzInputs: false } });
      await executeAction(ctx, { kind: 'type', el: await element(page, 'Title') });
      expect(await page.locator('#title').inputValue()).toBe('buttonmash 1');
      expect(await page.locator('#title').evaluate((el) => el === document.activeElement)).toBe(
        true,
      );
      expect(await page.locator('#qty').inputValue()).toBe('');
    } finally {
      await page.close();
    }
  });

  it('types a numeric value when viewport-only exploration runs without fuzzing', async () => {
    const page = await open('/text-input');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true, fuzzInputs: false } });
      const qty = (await discoverElements(page, true)).find((el) => el.type === 'number');
      await executeAction(ctx, { kind: 'type', el: qty });
      expect(await page.locator('#qty').inputValue()).toBe('1');
    } finally {
      await page.close();
    }
  });

  it.each(['type', 'submit-form'] as const)('skips a moved editor during %s', async (kind) => {
    const page = await open('/viewport-editor');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true, fuzzInputs: false } });
      const elements = await discoverElements(page, true);
      const el = elements.find((el) => el.name === 'Editor');
      const [form] = groupForms(elements);
      const result = await executeAction(ctx, kind === 'type' ? { kind, el } : { kind, form });
      expect(result.value).toMatch(/skipped/);
      expect(await page.locator('#editor').textContent()).toBe('');
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await pageLog(page)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('submits with a prefilled read-only required field', async () => {
    const page = await open('/viewport-readonly');
    try {
      const ctx = await context(page, {
        explore: { viewportOnly: true },
        budget: { interactionTimeoutMs: 250 },
      });
      const [form] = groupForms(await discoverElements(page, true));
      expect(await fillAndSubmit(ctx, form!)).toMatchObject({ submitted: true, fieldsFilled: 1 });
      expect(await pageLog(page)).toEqual(['submitted']);
    } finally {
      await page.close();
    }
  });

  it.each(['covered', 'off-screen'])('skips a %s field before generating input', async (state) => {
    const page = await open('/text-input');
    try {
      const el = await element(page, 'Title');
      await page.locator('#title').evaluate((field, state) => {
        if (state === 'off-screen') {
          (field as HTMLElement).style.marginTop = '150vh';
          return;
        }
        const cover = document.createElement('div');
        cover.style.cssText = 'position:fixed;inset:0;z-index:10';
        document.body.append(cover);
      }, state);
      const pick = vi.fn((values: readonly string[]) => values.at(-1)!);
      const ctx = await context(page, { explore: { viewportOnly: true } }, {
        pick,
      } as unknown as Rng);
      const result = await executeAction(ctx, { kind: 'type', el });
      expect(result.value).toBe('skipped: control is hidden, inert or outside the viewport');
      expect(pick).not.toHaveBeenCalled();
      expect(ctx.state.pendingCanaries.size).toBe(0);
      expect(await page.locator('#title').inputValue()).toBe('');
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('sends key actions only to the control already focused', async () => {
    const page = await open('/viewport');
    try {
      await page.locator('span').evaluate((el) => el.remove());
      const pick = vi.fn(() => 'Enter');
      const ctx = await context(page, { explore: { viewportOnly: true } }, {
        pick,
      } as unknown as Rng);
      const top = await element(page, 'At the top');
      const covered = await element(page, 'Covered button');
      await page.locator(top.selector).focus();

      const skipped = await executeAction(ctx, { kind: 'key', el: covered });
      expect(skipped.value).toBe('skipped: target not focused');
      expect(pick).not.toHaveBeenCalled();
      expect(await pageLog(page)).toEqual([]);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      await executeAction(ctx, { kind: 'key', el: top });
      expect(await pageLog(page)).toEqual(['top']);
    } finally {
      await page.close();
    }
  });

  it('waits for navigation when Enter submits the focused form field', async () => {
    const page = await open('/enter-search');
    try {
      await page.route(
        (url) => url.pathname === '/search',
        async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          await route.fulfill({ contentType: 'text/html', body: '<h1>Search results</h1>' });
        },
      );
      const alwaysEnter = { pick: () => 'Enter' } as unknown as Rng;
      const ctx = await context(page, { explore: { viewportOnly: true } }, alwaysEnter);
      await page.locator('#q').focus();

      const action = await executeAction(ctx, { kind: 'key', el: await element(page, 'Search') });

      expect(action).toMatchObject({ kind: 'key', value: 'Enter', navigated: true });
    } finally {
      await page.close();
    }
  });

  it('skips a viewport pointer action when the target moves after its initial check', async () => {
    const page = await open('/viewport');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const target = await element(page, 'At the top');
      const button = page.locator(target.selector);
      await page.addLocatorHandler(
        button,
        async (control) => {
          await control.evaluate((el: HTMLElement) => {
            el.style.transform = 'translateY(150vh)';
          });
        },
        { noWaitAfter: true, times: 1 },
      );

      const action = await executeAction(ctx, { kind: 'click', el: target });

      expect(action.value).toContain('skipped:');
      expect(await pageLog(page)).toEqual([]);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.each([
    { change: 'focus', reason: 'target not focused' },
    { change: 'visibility', reason: 'control is no longer reachable' },
  ])('skips Enter if $change changes while inspecting the form', async ({ change, reason }) => {
    const page = await open('/enter-search');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } }, {
        pick: () => 'Enter',
      } as unknown as Rng);
      const el = await element(page, 'Search');
      await page.locator('#q').focus();
      await page.locator('form').evaluate((form: HTMLFormElement, change) => {
        const elements = form.elements;
        const other = document.createElement('input');
        document.addEventListener('keydown', (event) =>
          (window as unknown as { log: (m: string) => void }).log(event.key),
        );
        document.body.append(other);
        Object.defineProperty(form, 'elements', {
          get() {
            if (change === 'focus') other.focus();
            else form.style.transform = 'translateY(150vh)';
            return elements;
          },
        });
      }, change);
      const result = await executeAction(ctx, { kind: 'key', el });
      expect(result.value).toBe(`Enter (skipped: ${reason})`);
      expect(await pageLog(page)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('does not submit a form when its submit button moves out of view', async () => {
    const page = await open('/viewport-submit');
    try {
      const ctx = await context(page, { explore: { viewportOnly: true } });
      const [form] = groupForms(await discoverElements(page, true));
      expect(form?.submit?.inViewport).toBe(true);
      const result = await fillAndSubmit(ctx, form!);
      expect(result.fieldsFilled).toBe(1);
      expect(result.submitted).toBe(false);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await pageLog(page)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('submits without filling a field that moves out of view after discovery', async () => {
    const page = await open('/viewport-optional');
    try {
      const ctx = await context(page, {
        explore: { viewportOnly: true, forms: { fillOptionalProbability: 1 } },
      });
      const [form] = groupForms(await discoverElements(page, true));
      expect(form?.fields[0]?.inViewport).toBe(true);
      await page.locator('#notes').evaluate((el) => {
        el.style.transform = 'translateY(150vh)';
      });
      expect(await fillAndSubmit(ctx, form!)).toMatchObject({
        submitted: true,
        fieldsFilled: 0,
      });
      expect(await page.locator('#notes').inputValue()).toBe('');
      expect(await pageLog(page)).toEqual(['submitted']);
    } finally {
      await page.close();
    }
  });

  it.each([
    { hidden: true, bypass: 'none' },
    { hidden: true, bypass: 'form' },
    { hidden: false, bypass: 'form' },
    { hidden: false, bypass: 'button' },
  ])(
    'honors native validation with hidden=$hidden and bypass=$bypass',
    async ({ hidden, bypass }) => {
      const page = await open('/viewport-hidden-required');
      try {
        const ctx = await context(page, { explore: { viewportOnly: true } });
        await page.locator('form').evaluate(
          (el: HTMLFormElement, { hidden, bypass }) => {
            if (!hidden) el.querySelector<HTMLInputElement>('input[required]')!.style.display = '';
            el.noValidate = bypass === 'form';
            el.querySelector<HTMLButtonElement>('button')!.formNoValidate = bypass === 'button';
          },
          { hidden, bypass },
        );
        const [form] = groupForms(await discoverElements(page, true));
        expect(form?.fields.map((field) => field.name)).toEqual(
          hidden ? ['notes'] : ['required', 'notes'],
        );
        const accepted = bypass !== 'none';
        expect(await fillAndSubmit(ctx, form!)).toMatchObject({
          submitted: accepted,
          abandoned: false,
          fieldsFilled: 0,
          retries: 0,
        });
        expect(await pageLog(page)).toEqual([accepted ? 'submitted' : 'invalid']);
      } finally {
        await page.close();
      }
    },
  );
});
