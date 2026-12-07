import fs from 'fs';
import path from 'path';
import { config, mount, VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import BundleModal from '../components/SupportBundleModal.vue';
import type { RunSnapshot } from '../utils/collection-runner';
import { FakeK8s } from './fake-k8s';

/*
 * Every run error code and every diagnosis code, as the dialog shows them, and the translation
 * file against every key the extension uses. The code lists are read from the source types, so a
 * new code without a translation or a dialog branch fails here.
 */

const PKG = path.join(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(PKG, rel), 'utf8');

/** The string literals of `export type <name> = ... ;` in a source file. */
function unionLiterals(rel: string, name: string): string[] {
  const src = read(rel);
  const m = src.match(new RegExp(`export type ${ name } =([\\s\\S]*?);`));

  if (!m) {
    throw new Error(`type ${ name } not found in ${ rel }`);
  }

  return Array.from(m[1].matchAll(/'([^']+)'/g)).map((x) => x[1]);
}

const DIAGNOSIS_CODES = unionLiterals('utils/bundle-manager.ts', 'DiagnosisCode');
const ACCESS_CHECK_IDS = unionLiterals('utils/bundle-manager.ts', 'AccessCheckId');
const RUN_ERROR_CODES = [...unionLiterals('utils/collection-runner.ts', 'RunErrorCode'), ...DIAGNOSIS_CODES];

/** Flattens the (simple, two-space indented) translation YAML into dotted keys. */
function translationKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  const stack: string[] = [];

  read('l10n/en-us.yaml').split('\n').forEach((line) => {
    const m = line.match(/^( *)([A-Za-z0-9_-]+):\s*(.*)$/);

    if (!m) {
      return;
    }
    const depth = m[1].length / 2;

    stack.length = depth;
    stack.push(m[2]);
    if (m[3]) {
      keys.set(stack.join('.'), m[3].replace(/^"(.*)"$/, '$1'));
    }
  });

  return keys;
}

const KEYS = translationKeys();

/** Every source file of the extension (no tests). */
function sourceFiles(dir = PKG): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);

    if (e.isDirectory()) {
      return ['__tests__', 'node_modules', 'l10n'].includes(e.name) ? [] : sourceFiles(p);
    }

    return /\.(ts|vue)$/.test(e.name) ? [p] : [];
  });
}

describe('translations', () => {
  const sources = sourceFiles().map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const literal = new Set(Array.from(sources.matchAll(/['"`](supportBundle\.[A-Za-z0-9_.]+[A-Za-z0-9_])['"`]/g)).map((m) => m[1]));
  const dynamicPrefixes = Array.from(sources.matchAll(/`(supportBundle\.[A-Za-z0-9_.]+\.)\$\{/g)).map((m) => m[1]);

  it('finds the code lists and the keys it checks', () => {
    expect(DIAGNOSIS_CODES).toContain('jobGone');
    expect(RUN_ERROR_CODES).toContain('notAnswering');
    expect(literal.size).toBeGreaterThan(20);
    expect(ACCESS_CHECK_IDS).toContain('grantRead');
    expect(dynamicPrefixes.sort()).toStrictEqual(['supportBundle.modal.diagnosis.', 'supportBundle.modal.diagnosis.', 'supportBundle.modal.error.', 'supportBundle.modal.permission.']);
  });

  it('every key the extension uses literally exists', () => {
    // a group name (e.g. in a comment) is fine when it has keys below it
    const isGroup = (k: string) => Array.from(KEYS.keys()).some((key) => key.startsWith(`${ k }.`));

    expect(Array.from(literal).filter((k) => !KEYS.has(k) && !isGroup(k))).toStrictEqual([]);
  });

  it('every diagnosis code, and the fallback, has a translation', () => {
    expect([...DIAGNOSIS_CODES, 'unknown'].filter((c) => !KEYS.has(`supportBundle.modal.diagnosis.${ c }`))).toStrictEqual([]);
  });

  it('every access check has a translation', () => {
    expect(ACCESS_CHECK_IDS.filter((c) => !KEYS.has(`supportBundle.modal.permission.${ c }`))).toStrictEqual([]);
  });

  it('every run error code has a translation under error or diagnosis', () => {
    expect(RUN_ERROR_CODES.filter((c) => !KEYS.has(`supportBundle.modal.error.${ c }`) && !KEYS.has(`supportBundle.modal.diagnosis.${ c }`))).toStrictEqual([]);
  });

  it('every translation is used, literally or as a code of its family', () => {
    const used = (k: string) => literal.has(k) ||
      (k.startsWith('supportBundle.modal.error.') && RUN_ERROR_CODES.includes(k.slice('supportBundle.modal.error.'.length))) ||
      (k.startsWith('supportBundle.modal.diagnosis.') && [...DIAGNOSIS_CODES, 'unknown'].includes(k.slice('supportBundle.modal.diagnosis.'.length))) ||
      (k.startsWith('supportBundle.modal.permission.') && ACCESS_CHECK_IDS.includes(k.slice('supportBundle.modal.permission.'.length)));

    expect(Array.from(KEYS.keys()).filter((k) => !used(k))).toStrictEqual([]);
  });

  it('every key is prefixed with the product name and has a non-empty value', () => {
    KEYS.forEach((v, k) => {
      expect(k.startsWith('supportBundle.')).toBe(true);
      expect(v.trim()).not.toBe('');
    });
  });

  it('placeholders are balanced', () => {
    KEYS.forEach((v, k) => {
      let depth = 0;

      for (const ch of v) {
        depth += ch === '{' ? 1 : ch === '}' ? -1 : 0;
        expect(depth).toBeGreaterThanOrEqual(0);
      }
      expect({ key: k, depth }).toStrictEqual({ key: k, depth: 0 });
    });
  });
});

// --- the dialog for every code --------------------------------------------------------------

interface MockRunner {
  onUpdate: (s: RunSnapshot) => void;
  start: jest.Mock;
  stop: jest.Mock;
  abort: jest.Mock;
  snapshot: RunSnapshot;
}

const mockRunner: MockRunner = {
  onUpdate: () => undefined,
  start:    jest.fn(() => Promise.resolve(true)),
  stop:     jest.fn(),
  abort:    jest.fn(() => Promise.resolve()),
  snapshot: { state: 'idle', progress: 0 },
};

jest.mock('../utils/collection-runner', () => ({
  CollectionRunner: jest.fn((_client: unknown, onUpdate: (s: RunSnapshot) => void) => {
    mockRunner.onUpdate = onUpdate;

    return mockRunner;
  })
}));

let mockStore: { getters: Record<string, unknown>; dispatch: jest.Mock; commit: jest.Mock };

jest.mock('vuex', () => ({ useStore: () => mockStore }));

// Light stand-ins for the shell components that render their text props and slots.
jest.mock('@components/Card', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    Card: dc({
      name:  'Card',
      props: { showHighlightBorder: Boolean },
      setup(_: unknown, { slots }: { slots: Record<string, () => unknown> }) {
        return () => hh('div', { class: 'card' }, [slots.title?.(), slots.body?.(), slots.actions?.()]);
      }
    })
  };
});
jest.mock('@components/Banner/Banner.vue', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    __esModule: true,
    default:    dc({
      name:  'Banner',
      props: { color: String, labelKey: String },
      setup(props: { color: string; labelKey?: string }, { slots }: { slots: Record<string, () => unknown> }) {
        return () => hh('div', { class: `banner banner-${ props.color }` }, [props.labelKey, slots.default?.()]);
      }
    })
  };
});
jest.mock('@components/Accordion', () => {
  const { defineComponent: dc, h: hh, ref: rr } = jest.requireActual('vue');

  // Like shell's Accordion: the header toggles on click, the body is hidden while closed.
  return {
    Accordion: dc({
      name:  'Accordion',
      props: {
        title: String, titleKey: String, openInitially: Boolean
      },
      setup(props: { openInitially: boolean }, { slots, expose }: { slots: Record<string, () => unknown>; expose: (e: Record<string, unknown>) => void }) {
        const isOpen = rr(props.openInitially);

        expose({ isOpen });

        return () => hh('div', { class: 'accordion' }, [
          hh('div', {
            class:   'accordion-header',
            onClick: () => {
              isOpen.value = !isOpen.value;
            }
          }, slots.header?.()),
          hh('div', { class: 'accordion-body', style: isOpen.value ? '' : 'display: none;' }, slots.default?.()),
        ]);
      }
    })
  };
});
jest.mock('@components/Form/Checkbox', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    Checkbox: dc({
      name: 'Checkbox', props: { value: Boolean, labelKey: String }, setup: () => () => hh('label')
    })
  };
});
jest.mock('@components/Form/LabeledInput', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    LabeledInput: dc({
      name:  'LabeledInput',
      props: {
        value: String, labelKey: String, subLabel: String
      },
      setup: () => () => hh('div')
    })
  };
});
jest.mock('@shell/components/graph/Circle.vue', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    __esModule: true,
    default:    dc({
      name:  'GraphCircle',
      props: {
        percentage: Number, showText: Boolean, primaryStrokeColor: String, secondaryStrokeColor: String, strokeWidth: Number
      },
      setup(props: { percentage: number }) {
        return () => hh('div', { class: 'graph-circle', 'data-percentage': String(props.percentage) }, `${ Math.round(props.percentage * 100) }%`);
      }
    })
  };
});
jest.mock('@shell/components/form/UnitInput.vue', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    __esModule: true,
    default:    dc({
      name:  'UnitInput',
      props: {
        value: [Number, String], labelKey: String, tooltipKey: String, suffix: String, subLabel: String, min: [Number, String], placeholder: [Number, String]
      },
      emits: ['update:value'],
      setup(props: { suffix: string; subLabel?: string; labelKey: string }) {
        // Listeners such as @keydown fall through to this root input, as they reach the real one.
        return () => hh('input', {
          class: 'unit-input', 'data-label': props.labelKey, 'data-suffix': props.suffix, 'data-sub-label': props.subLabel || ''
        });
      }
    })
  };
});
jest.mock('@shell/components/AsyncButton.vue', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    __esModule: true,
    default:    dc({
      name:  'AsyncButton',
      props: { actionLabel: String, disabled: Boolean },
      emits: ['click'],
      setup(props: { actionLabel: string; disabled: boolean }) {
        return () => hh('button', {
          class: 'async-button', type: 'button', disabled: props.disabled
        }, props.actionLabel);
      }
    })
  };
});
jest.mock('@shell/components/form/LabeledSelect.vue', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    __esModule: true,
    default:    dc({
      name:  'LabeledSelect',
      props: {
        value: Array, options: Array, loading: Boolean, placeholder: String, multiple: Boolean, searchable: Boolean, taggable: Boolean
      },
      setup: () => () => hh('div')
    })
  };
});

const DETAIL = 'cluster says <b>no</b>';

async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
  await nextTick();
}

const wrappers: VueWrapper[] = [];

async function showing(snapshot: RunSnapshot): Promise<VueWrapper> {
  const wrapper = mount(BundleModal, { props: { cluster: { id: 'c-m-abc12345', name: 'prod' } } });

  wrappers.push(wrapper);
  await flush();
  mockRunner.onUpdate(snapshot);
  await flush();

  return wrapper;
}

const buttons = (w: VueWrapper) => w.findAll('button').map((b) => b.text());

beforeEach(() => {
  delete config.global.mocks.t;
  const fake = new FakeK8s({ apiGroups: ['apps', 'batch'] });

  mockStore = {
    getters:  { 'i18n/t': (key: string) => key, 'management/byId': () => undefined },
    dispatch: jest.fn((action: string, payload: unknown) => fake.dispatch(action, payload)),
    commit:   jest.fn(),
  };
});

afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount());
});

describe('the dialog for every run error code', () => {
  it.each(RUN_ERROR_CODES)('%s: a translated message that exists and the cluster detail as text', async(code) => {
    const w = await showing({
      state: 'error', progress: 30, errorCode: code as RunSnapshot['errorCode'], error: DETAIL
    });
    const banner = w.find('.banner-error');

    expect(banner.exists()).toBe(true);
    const key = banner.text().match(/supportBundle\.modal\.(error|diagnosis)\.[A-Za-z]+/)?.[0];

    expect(key?.endsWith(`.${ code }`)).toBe(true);
    expect(KEYS.has(key as string)).toBe(true);
    expect(banner.find('code').text()).toBe(DETAIL);
    expect(banner.html()).not.toContain('<b>');

    expect(w.find('[role="status"]').text()).toBe(key);
  });

  it.each(RUN_ERROR_CODES.filter((c) => c !== 'busy'))('%s: offers a retry', async(code) => {
    const w = await showing({
      state: 'error', progress: 30, errorCode: code as RunSnapshot['errorCode']
    });
    const b = buttons(w);

    expect(b).toContain('supportBundle.modal.closeBtn');
    expect(b).toContain('supportBundle.modal.startBtn');
    expect(b).not.toContain('supportBundle.modal.replaceBtn');
    expect(w.text()).toContain('supportBundle.modal.retryText');
  });

  it('busy: offers to replace the running collection instead of a retry', async() => {
    const w = await showing({
      state: 'error', progress: 0, errorCode: 'busy'
    });
    const b = buttons(w);

    expect(b).toContain('supportBundle.modal.closeBtn');
    expect(b).toContain('supportBundle.modal.replaceBtn');
    expect(b).not.toContain('supportBundle.modal.startBtn');
    expect(w.text()).toContain('supportBundle.modal.busyText');
  });

  it('an error without a code falls back to a translation that exists', async() => {
    const w = await showing({ state: 'error', progress: 0 });

    expect(w.find('.banner-error').text()).toContain('supportBundle.modal.diagnosis.unknown');
    expect(KEYS.has('supportBundle.modal.diagnosis.unknown')).toBe(true);
    expect(w.find('.banner-error code').exists()).toBe(false);
  });
});

describe('the dialog for every diagnosis while waiting', () => {
  it.each(DIAGNOSIS_CODES)('%s: a translated status that exists, followed by the cluster detail', async(code) => {
    const w = await showing({
      state: 'collecting', progress: 10, waiting: { code: code as never, detail: DETAIL }
    });
    const key = `supportBundle.modal.diagnosis.${ code }`;

    expect(KEYS.has(key)).toBe(true);
    expect(w.text()).toContain(key);
    expect(w.text()).toContain(DETAIL);
    expect(w.find('[role="status"]').text()).toBe(key);
    expect(buttons(w)).toStrictEqual(['supportBundle.modal.abortBtn']);
  });

  it.each(['init', 'cluster bundle', 'prometheus bundle', 'node bundle', 'package', 'done'])('phase %s has a translated status', async(phase) => {
    const w = await showing({
      state: 'collecting', progress: 50, phase
    });
    const status = w.find('[role="status"]').text();

    expect(status.startsWith('supportBundle.modal.phase.')).toBe(true);
    expect(KEYS.has(status)).toBe(true);
  });

  it('an unknown phase shows the generic waiting text', async() => {
    const w = await showing({
      state: 'collecting', progress: 50, phase: 'something new'
    });

    expect(w.find('[role="status"]').text()).toBe('supportBundle.modal.status.waiting');
  });
});
