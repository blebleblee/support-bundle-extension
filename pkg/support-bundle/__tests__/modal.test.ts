import { config, mount, VueWrapper } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import BundleModal from '../components/SupportBundleModal.vue';
import {
  CREATED_BY_LABEL, DEFAULT_IMAGE, MANAGER_PREFIX, imagePath, RUN_LABEL
} from '../utils/bundle-manager';
import type { BundleStatus } from '../utils/bundle-manager';
import { FakeK8s, K8sObj, RequestPayload, k8sError } from './fake-k8s';
import { sessionSupportconfig } from '../utils/session-options';

interface MockStore {
  getters: Record<string, unknown>;
  dispatch: jest.Mock;
  commit: jest.Mock;
}

let mockStore: MockStore;

jest.mock('vuex', () => ({ useStore: () => mockStore }));

// Light stand-ins for the shell components: they render their text props and slots so the tests
// can see which strings reach the page.
jest.mock('@components/Card', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    Card: dc({
      name:  'Card',
      props: { showHighlightBorder: Boolean },
      setup(_: unknown, { slots }: { slots: Record<string, () => unknown> }) {
        return () => hh('div', { class: 'card' }, [
          hh('div', { class: 'card-title' }, slots.title?.()),
          hh('div', { class: 'card-body' }, slots.body?.()),
          hh('div', { class: 'card-actions' }, slots.actions?.()),
        ]);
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
      name:  'Checkbox',
      props: {
        value: Boolean, labelKey: String, tooltipKey: String
      },
      emits: ['update:value'],
      setup(props: { value: boolean; labelKey: string; tooltipKey?: string }) {
        return () => hh('label', { class: 'checkbox' }, props.labelKey);
      }
    })
  };
});
jest.mock('@components/Form/LabeledInput', () => {
  const { defineComponent: dc, h: hh } = jest.requireActual('vue');

  return {
    LabeledInput: dc({
      name:  'LabeledInput',
      props: {
        value: String, labelKey: String, subLabel: String, type: String, required: Boolean, minHeight: Number
      },
      emits: ['update:value'],
      setup(props: { value: string; labelKey: string; subLabel: string }) {
        return () => hh('div', { class: 'labeled-input' }, [props.labelKey, ' ', props.subLabel]);
      }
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
      setup(props: { actionLabel: string; disabled: boolean }, { emit }: { emit: (e: string, ...args: unknown[]) => void }) {
        return () => hh('button', {
          class: 'async-button', type: 'button', disabled: props.disabled, onClick: () => emit('click', () => undefined)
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
        value: Array, options: Array, loading: Boolean, placeholder: String, multiple: Boolean, searchable: Boolean, taggable: Boolean, tooltip: String
      },
      emits: ['update:value'],
      setup(props: { placeholder: string }) {
        return () => hh('div', { class: 'labeled-select' }, props.placeholder);
      }
    })
  };
});

const CLUSTER_ID = 'c-m-abc12345';
const BASE = `/k8s/clusters/${ CLUSTER_ID }`;
/** Old-layout runs (0.3) lived here; new runs have their own namespace. */
const NS = 'cattle-system';
const JOBS = `/apis/batch/v1/namespaces/${ NS }/jobs`;
const RUN_NS_PREFIX = 'support-bundle-';
const PODS = `/api/v1/namespaces/${ NS }/pods`;
const SSAR = '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews';
const RUN_COLLECTIONS = [
  JOBS, PODS, `/api/v1/namespaces/${ NS }/services`, `/api/v1/namespaces/${ NS }/serviceaccounts`,
  `/apis/rbac.authorization.k8s.io/v1/namespaces/${ NS }/roles`, `/apis/rbac.authorization.k8s.io/v1/namespaces/${ NS }/rolebindings`,
  '/apis/rbac.authorization.k8s.io/v1/clusterroles', '/apis/rbac.authorization.k8s.io/v1/clusterrolebindings',
];

/** A Job's container env as name -> value. */
type Job = K8sObj & { spec: { template: { spec: { containers: Array<{ image: string; env: Array<{ name: string; value?: string }> }> } } } };

/** Every string `t()` returned, so the text check can strip them. */
let translated: string[];

function translate(key: string, args?: Record<string, unknown>): string {
  const out = args ? `${ key }${ JSON.stringify(args) }` : key;

  translated.push(out);

  return out;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}

function deferred<T>(): Deferred<T> {
  let res!: (v: T) => void;
  const promise = new Promise<T>((resolve) => {
    res = resolve;
  });

  return { promise, resolve: res };
}

/** The `system-default-registry` setting; reactive, like the real store. */
const registry = ref('');

let fake: FakeK8s;
/** Answers of the manager's `/status`, in order; the last one repeats. An Error is a 503. */
let statuses: Array<BundleStatus | Error>;
/** Holds matching requests until the promise settles, then hands them to the fake. */
let holdUntil: ((payload: RequestPayload) => Promise<void> | undefined) | undefined;

function makeStore(): MockStore {
  return {
    getters: {
      'i18n/t':          translate,
      'management/byId': (type: string, id: string) => {
        return type === 'management.cattle.io.setting' && id === 'system-default-registry' && registry.value ? { value: registry.value } : undefined;
      },
    },
    dispatch: jest.fn(async(action: string, payload: RequestPayload) => {
      const held = holdUntil?.(payload);

      if (held) {
        await held;
      }

      return fake.dispatch(action, payload);
    }),
    commit: jest.fn(),
  };
}

/** Microtask flush that also works under fake timers. */
async function flush(): Promise<void> {
  for (let i = 0; i < 400; i++) {
    await Promise.resolve();
  }
  await nextTick();
}

const wrappers: VueWrapper[] = [];

async function mountModal(cluster = { id: CLUSTER_ID, name: 'prod' }, attachTo?: HTMLElement): Promise<VueWrapper> {
  const wrapper = mount(BundleModal, { props: { cluster }, attachTo });

  wrappers.push(wrapper);
  await flush();

  return wrapper;
}

const requests = (method: string, path: RegExp | string = /./) => fake.callsMatching(method, path);
/** Deletes of a run (its namespace). */
const jobDeletes = () => requests('DELETE', new RegExp(`^/api/v1/namespaces/${ RUN_NS_PREFIX }`)).length;
/** Jobs in any namespace. */
const jobs = () => Array.from(fake.objects.entries()).filter(([k]) => /^\/apis\/batch\/v1\/namespaces\/[^/]+\/jobs\/[^/]+$/.test(k)).map(([, o]) => o) as Job[];
/** The run namespace of a Job. */
const nsOf = (job: K8sObj) => job.metadata?.namespace || '';
const statusPolls = () => requests('GET', /\/proxy\/status$/).length;

/** Objects a run left in the cluster once the garbage collector has caught up. */
function leftovers(): string[] {
  fake.runNamespaceController();

  return Array.from(fake.objects.keys())
    .filter((k) => k.includes(`/namespaces/${ RUN_NS_PREFIX }`) || RUN_COLLECTIONS.some((c) => k.startsWith(`${ c }/`)))
    .sort();
}

function buttonByText(wrapper: VueWrapper, text: string) {
  const btn = wrapper.findAll('button').find((b) => b.text().includes(text));

  if (!btn) {
    throw new Error(`no button ${ text } in: ${ wrapper.text() }`);
  }

  return btn;
}

const hasButton = (wrapper: VueWrapper, text: string) => wrapper.findAll('button').some((b) => b.text().includes(text));

/** The LabeledInput with this label key. */
function inputByKey(wrapper: VueWrapper, key: string) {
  return wrapper.findAllComponents({ name: 'LabeledInput' }).find((c) => c.props('labelKey') === key);
}

/** The collector image field, opened with its Change link first. */
async function imageInput(wrapper: VueWrapper): Promise<NonNullable<ReturnType<typeof inputByKey>>> {
  if (!inputByKey(wrapper, 'supportBundle.modal.image')) {
    await wrapper.find('.image-change').trigger('click');
    await flush();
  }

  return inputByKey(wrapper, 'supportBundle.modal.image') as NonNullable<ReturnType<typeof inputByKey>>;
}
const unitInput = (wrapper: VueWrapper, key: string) => wrapper.findAllComponents({ name: 'UnitInput' }).find((c) => c.props('labelKey') === key) as NonNullable<ReturnType<typeof inputByKey>>;

async function setInput(wrapper: VueWrapper, key: string, value: unknown): Promise<void> {
  const c = inputByKey(wrapper, key) || unitInput(wrapper, key);

  c.vm.$emit('update:value', value);
  await flush();
}

/** Fills the required description (when the form shows it) and presses Start. */
async function startRun(wrapper: VueWrapper): Promise<void> {
  const description = inputByKey(wrapper, 'supportBundle.modal.descriptionLabel');

  if (description && !description.props('value')) {
    await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'Pods restart');
  }
  await buttonByText(wrapper, 'supportBundle.modal.startBtn').trigger('click');
  await flush();
}

/** Advances to the next status poll (default poll interval: 3s). */
async function poll(): Promise<void> {
  await jest.advanceTimersByTimeAsync(3000);
  await flush();
}

const READY: BundleStatus = {
  Progress: 100, Phase: 'done', Error: false, FileName: 'b.zip'
};

/** Text that does not come from t(), the cluster, or the given dynamic values. */
function untranslatedText(wrapper: VueWrapper, dynamic: string[] = []): string {
  // Label keys that extend a translated key (`description` -> `descriptionLabel`) go first, so the
  // translated one does not split them.
  let text = wrapper.text()
    .replace(/supportBundle\.modal\.(issueUrl|descriptionLabel)/g, '')
    // The circle's percentage is a number, not text.
    .replace(/\d+%/g, '');

  [...translated, ...dynamic]
    .sort((a, b) => b.length - a.length)
    .forEach((s) => {
      text = text.split(s).join(' ');
    });

  // Keys handed to shell components as `labelKey` are translated by the component itself.
  return text
    .replace(/supportBundle\.modal\.(tolerations|debugLogs|image|sensitive|status\.ready|supportconfig)/g, '')
    .replace(/[\s:().]/g, '');
}

function seedOtherRun(): void {
  fake.seed(JOBS, { metadata: { name: `${ MANAGER_PREFIX }other`, labels: { [CREATED_BY_LABEL]: 'true', [RUN_LABEL]: 'rancher-bundle-other' } } });
}

beforeEach(() => {
  // jest.setup.js installs a global `t` mock that would shadow the component's own `t`.
  delete config.global.mocks.t;
  jest.useFakeTimers();
  translated = [];
  registry.value = '';
  holdUntil = undefined;
  statuses = [new Error('503')];
  fake = new FakeK8s({ groupResources: { apps: [{ resource: 'deployments', verbs: ['list'] }], batch: [{ resource: 'jobs', verbs: ['list'] }] } });
  ['default', 'kube-system', 'cattle-system', 'team-app', 'fleet-default'].forEach((name) => fake.seed('/api/v1/namespaces', { metadata: { name } }));
  fake.on('GET', /\/proxy\/status$/, () => {
    const next = statuses.length > 1 ? statuses.shift() : statuses[0];

    if (!next || next instanceof Error) {
      throw k8sError(503, 'no endpoints available for service');
    }

    return next;
  });
  mockStore = makeStore();
});

afterEach(() => {
  wrappers.splice(0).forEach((w) => {
    try {
      w.unmount();
    } catch {
      // already unmounted
    }
  });
  jest.useRealTimers();
});

describe('support bundle dialog', () => {
  describe('form', () => {
    it('lists namespaces of the target cluster through management/request', async() => {
      const wrapper = await mountModal();

      // Once for the field; the other lists (by label) are the sweep of abandoned runs.
      expect(requests('GET', '/api/v1/namespaces').filter((c) => !c.url.includes('labelSelector'))).toHaveLength(1);
      expect(mockStore.dispatch.mock.calls.every(([action]) => action === 'management/request')).toBe(true);
      fake.calls.forEach((c) => expect(c.clusterId).toBe(CLUSTER_ID));

      const select = wrapper.findComponent({ name: 'LabeledSelect' });

      // Standard namespaces are not offered again.
      expect(select.props('options')).toStrictEqual([
        { label: 'supportBundle.modal.selectAll', value: '__select_all__' },
        { label: 'fleet-default', value: 'fleet-default' },
        { label: 'team-app', value: 'team-app' },
      ]);
      expect(select.props('loading')).toBe(false);
    });

    it('offers Select All first, then Unselect All once everything is selected', async() => {
      const wrapper = await mountModal();
      const select = wrapper.findComponent({ name: 'LabeledSelect' });
      const first = () => (select.props('options') as Array<{ value: string }>)[0].value;

      expect(first()).toBe('__select_all__');
      select.vm.$emit('update:value', ['my-typed', '__select_all__']);
      await flush();
      // Typed namespaces stay; the control entry is never part of the value.
      expect(select.props('value')).toStrictEqual(['my-typed', 'fleet-default', 'team-app']);
      expect(first()).toBe('__unselect_all__');
      expect((select.props('options') as Array<{ label: string }>)[0].label).toBe('supportBundle.modal.unselectAll');

      select.vm.$emit('update:value', ['fleet-default']);
      await flush();
      expect(first()).toBe('__select_all__');
      select.vm.$emit('update:value', ['fleet-default', 'team-app']);
      await flush();
      expect(first()).toBe('__unselect_all__');
      select.vm.$emit('update:value', ['fleet-default', 'team-app', '__unselect_all__']);
      await flush();
      expect(select.props('value')).toStrictEqual([]);
      expect(hasButton(wrapper, 'supportBundle.modal.selectAll')).toBe(false);
    });

    it('offers no control entry when there are no namespaces to add', async() => {
      const wrapper = await mountModal({ id: 'local', name: 'local' });

      fake.objects.delete('/api/v1/namespaces/team-app');
      const select = wrapper.findComponent({ name: 'LabeledSelect' });

      expect((select.props('options') as Array<{ value: string }>)[0].value).toBe('__select_all__');
      const empty = await mountModal({ id: 'local', name: 'local' });

      expect(empty.findComponent({ name: 'LabeledSelect' }).props('options')).toStrictEqual([]);
    });

    it('lists the standard namespaces of the local and of a downstream cluster', async() => {
      // Named in the tooltip of the namespace field.
      const standard = (w: VueWrapper) => (JSON.parse(String(w.findComponent({ name: 'LabeledSelect' }).props('tooltip')).match(/supportBundle\.modal\.namespacesTooltip(\{.*?\})/)?.[1] || '{}') as { list: string }).list.split(', ');
      const local = await mountModal({ id: 'local', name: 'local' });

      expect(standard(local)).toStrictEqual(expect.arrayContaining(['fleet-default', 'cattle-system']));
      expect(local.findComponent({ name: 'LabeledSelect' }).props('options')).toStrictEqual([
        { label: 'supportBundle.modal.selectAll', value: '__select_all__' }, { label: 'team-app', value: 'team-app' }
      ]);
      expect(standard(await mountModal())).toStrictEqual(['default', 'kube-system', 'cattle-system']);
    });

    it('names the cluster, with its ID only when it differs from the name', async() => {
      expect((await mountModal({ id: 'local', name: 'local' })).text()).toContain('supportBundle.modal.cluster{"name":"local"}');
      expect((await mountModal()).text()).toContain(`supportBundle.modal.cluster{"name":"prod (${ CLUSTER_ID })"}`);
    });

    it('keeps the modal manager attributes off the root element', async() => {
      const wrapper = mount(BundleModal, {
        props: { cluster: { id: CLUSTER_ID, name: 'prod' } },
        attrs: { resources: [{ id: CLUSTER_ID }], registerBackgroundClosing: () => undefined },
      });

      wrappers.push(wrapper);
      await flush();
      expect(wrapper.attributes('resources')).toBeUndefined();
      expect(wrapper.attributes('registerbackgroundclosing')).toBeUndefined();
      expect(wrapper.attributes('register-background-closing')).toBeUndefined();
    });

    it('renders no hard-coded English', async() => {
      registry.value = 'reg.example.com';
      const wrapper = await mountModal();

      expect(untranslatedText(wrapper)).toBe('');
    });
  });

  describe('form fields (as in Harvester)', () => {
    it('shows the Harvester title, a tip with a documentation link, and the fields in order', async() => {
      const wrapper = await mountModal();
      const html = wrapper.html();
      const order = ['supportBundle.modal.issueUrl', 'supportBundle.modal.descriptionLabel', 'supportBundle.modal.namespaces', 'timeoutLabel', 'expirationLabel', 'nodeTimeoutLabel', 'supportBundle.modal.tolerations', 'supportBundle.modal.debugLogs', 'supportBundle.modal.supportconfig', 'supportBundle.modal.imageLine'];
      const at = order.map((k) => html.indexOf(k));

      expect(wrapper.text()).toContain('supportBundle.modal.title');
      expect(wrapper.find('a[target="_blank"]').attributes('href')).toMatch(/README\.md#dialog-fields$/);
      expect(wrapper.find('a[target="_blank"]').attributes('rel')).toBe('noopener noreferrer');
      at.forEach((p) => expect(p).toBeGreaterThan(-1));
      expect([...at].sort((a, b) => a - b)).toStrictEqual(at);
      expect(hasButton(wrapper, 'supportBundle.modal.closeBtn')).toBe(true);
    });

    it('requires a description before Start, and passes it to the collector literally', async() => {
      const wrapper = await mountModal();
      const start = () => buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled');

      expect(inputByKey(wrapper, 'supportBundle.modal.descriptionLabel')?.props()).toMatchObject({ required: true, type: 'multiline' });
      expect(start()).toBeDefined();
      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', '   ');
      expect(start()).toBeDefined();
      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', ' Pods $(SUPPORT_BUNDLE_NAME) crash ');
      expect(start()).toBeUndefined();
      await startRun(wrapper);
      const c = jobs()[0].spec.template.spec.containers[0] as { env: Array<{ name: string; value?: string }>; args?: string[] };

      expect(c.env.find((e) => e.name === 'SUPPORT_BUNDLE_DESCRIPTION')?.value).toBe('Pods $$(SUPPORT_BUNDLE_NAME) crash');
      expect(c.args).toContain('--description=$(SUPPORT_BUNDLE_DESCRIPTION)');
      expect(c.env.find((e) => e.name === 'SUPPORT_BUNDLE_ISSUE_URL')).toBeUndefined();
      expect(c.args).not.toContain('--issue-url=$(SUPPORT_BUNDLE_ISSUE_URL)');
    });

    it('accepts only an http(s) issue URL, and passes it on', async() => {
      const wrapper = await mountModal();
      const start = () => buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled');

      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'x');
      for (const bad of ['jira-123', 'ftp://h/x', 'javascript:alert(1)', 'https://']) {
        await setInput(wrapper, 'supportBundle.modal.issueUrl', bad);
        expect(wrapper.find('.text-error').text()).toBe('supportBundle.modal.issueUrlInvalid');
        expect(start()).toBeDefined();
      }
      await setInput(wrapper, 'supportBundle.modal.issueUrl', ' https://jira.example.com/browse/SUP-1 ');
      expect(wrapper.find('.text-error').exists()).toBe(false);
      await startRun(wrapper);
      const c = jobs()[0].spec.template.spec.containers[0] as { env: Array<{ name: string; value?: string }>; args?: string[] };

      expect(c.env.find((e) => e.name === 'SUPPORT_BUNDLE_ISSUE_URL')?.value).toBe('https://jira.example.com/browse/SUP-1');
      expect(c.args).toContain('--issue-url=$(SUPPORT_BUNDLE_ISSUE_URL)');
    });

    it('maps timeout + expiration to the Job deadline (default 80 min, at most 6 h)', async() => {
      const deadline = async(timeout?: unknown, expiration?: unknown) => {
        fake = new FakeK8s({ groupResources: { batch: [{ resource: 'jobs', verbs: ['list'] }] } });
        fake.on('GET', /\/proxy\/status$/, () => {
          throw k8sError(503, 'no endpoints');
        });
        const wrapper = await mountModal();

        if (timeout !== undefined) {
          await setInput(wrapper, 'supportBundle.modal.timeoutLabel', timeout);
        }
        if (expiration !== undefined) {
          await setInput(wrapper, 'supportBundle.modal.expirationLabel', expiration);
        }
        await startRun(wrapper);

        return (jobs()[0].spec as unknown as { activeDeadlineSeconds: number }).activeDeadlineSeconds;
      };

      expect(await deadline()).toBe(80 * 60);
      expect(await deadline(100, 20)).toBe(120 * 60);
      expect(await deadline(300, 300)).toBe(6 * 60 * 60);
      // Empty or invalid fields take the defaults.
      expect(await deadline('', '0')).toBe(80 * 60);
    });

    it('ends the run with a timed-out error when the timeout passes, and removes the collector', async() => {
      const wrapper = await mountModal();

      await setInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel', 1);
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 6);
      await startRun(wrapper);
      expect(wrapper.text()).toContain('supportBundle.modal.keepOpen');
      await jest.advanceTimersByTimeAsync(6 * 60 * 1000 + 1000);
      await flush();
      expect(wrapper.find('.banner-error').text()).toBe('supportBundle.modal.error.timeout');
      expect(requests('DELETE', new RegExp(`^/api/v1/namespaces/${ RUN_NS_PREFIX }`)).length).toBeGreaterThan(0);
      expect(leftovers()).toStrictEqual([]);
    });

    it('shows the deadline from the start as timeout plus expiration', async() => {
      statuses = [READY];
      const wrapper = await mountModal();
      const before = Date.now();

      await setInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel', 5);
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 10);
      await setInput(wrapper, 'supportBundle.modal.expirationLabel', 20);
      await startRun(wrapper);
      await poll();
      const time = JSON.parse(wrapper.text().match(/supportBundle\.modal\.deadline(\{.*?\})/)?.[1] || '{}').time;

      expect(time).toBe(new Date(before + 30 * 60 * 1000).toLocaleTimeString());
      expect(hasButton(wrapper, 'supportBundle.modal.extendBtn')).toBe(true);
    });

    it('rejects e, +, -, and . in the minute fields, and keeps whole minutes of at least one', async() => {
      const wrapper = await mountModal();
      const field = unitInput(wrapper, 'supportBundle.modal.timeoutLabel');

      ['e', 'E', '+', '-', '.'].forEach((key) => {
        const ev = new KeyboardEvent('keydown', { key, cancelable: true });

        field.element.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
      });
      const digit = new KeyboardEvent('keydown', { key: '5', cancelable: true });

      field.element.dispatchEvent(digit);
      expect(digit.defaultPrevented).toBe(false);

      expect(field.props('value')).toBe(50);
      expect(field.props('suffix')).toBe('supportBundle.modal.minutes{"count":50}');
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', '15');
      expect(field.props('value')).toBe(15);
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 0);
      expect(field.props('value')).toBeNull();
      expect(field.props('suffix')).toBe('supportBundle.modal.minutes{"count":50}');
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 1.5);
      expect(field.props('value')).toBeNull();
      expect(unitInput(wrapper, 'supportBundle.modal.expirationLabel').props('value')).toBe(30);
      expect(unitInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel').props('value')).toBe(30);
    });

    it('shows the node timeout raised to 35 minutes with supportconfig, and puts it back after', async() => {
      const wrapper = await mountModal();
      const node = () => unitInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel');

      await setInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel', 20);
      sessionSupportconfig.value = true;
      await flush();
      expect(node().props('value')).toBe(35);
      expect(wrapper.text()).toContain('supportBundle.modal.supportconfigNotice{"min":35}');
      sessionSupportconfig.value = false;
      await flush();
      expect(node().props('value')).toBe(20);
      expect(wrapper.text()).not.toContain('supportBundle.modal.supportconfigNotice');

      // A longer value is kept as it is.
      await setInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel', 50);
      sessionSupportconfig.value = true;
      await flush();
      expect(node().props('value')).toBe(50);
      // The timeout has to outlast the node timeout.
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 60);
      await startRun(wrapper);
      const env = jobs()[0].spec.template.spec.containers[0].env;

      expect(env.find((e) => e.name === 'SUPPORT_BUNDLE_NODE_TIMEOUT')?.value).toBe('50m');
      sessionSupportconfig.value = false;
    });

    it('starts from a Harvester cluster\'s own support bundle settings', async() => {
      const SETTINGS = '/apis/harvesterhci.io/v1beta1/settings';

      fake.seed(SETTINGS, {
        metadata: { name: 'support-bundle-timeout' }, default: '50', value: '45'
      } as K8sObj);
      fake.seed(SETTINGS, {
        metadata: { name: 'support-bundle-expiration' }, default: '30', value: ''
      } as K8sObj);
      fake.seed(SETTINGS, {
        metadata: { name: 'support-bundle-node-collection-timeout' }, default: '30', value: '0'
      } as K8sObj);
      fake.seed(SETTINGS, { metadata: { name: 'support-bundle-namespaces' }, value: 'team-app, kube-system' } as K8sObj);
      const wrapper = await mountModal();

      expect(unitInput(wrapper, 'supportBundle.modal.timeoutLabel').props('value')).toBe(45);
      expect(unitInput(wrapper, 'supportBundle.modal.expirationLabel').props('value')).toBe(30);
      // 0 is "no limit" in Harvester; a run here always has one.
      expect(unitInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel').props('value')).toBe(30);
      expect(wrapper.findComponent({ name: 'LabeledSelect' }).props('value')).toStrictEqual(['team-app']);
    });

    it('keeps its own defaults when the settings cannot be read', async() => {
      fake.forbid('GET', /harvesterhci\.io/);
      const wrapper = await mountModal();

      expect(unitInput(wrapper, 'supportBundle.modal.timeoutLabel').props('value')).toBe(50);
      expect(wrapper.find('.banner-error').exists()).toBe(false);
    });
  });

  describe('resilience and focus', () => {
    it('warns when only core resources are collected', async() => {
      fake.fail('GET', /^\/apis$/, 503, 'discovery down');
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(wrapper.find('.banner-warning').text()).toBe('supportBundle.modal.coreOnly');
    });

    it('keeps the extend button after a failed extension, says so, and a retry works', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      fake.fail('GET', /\/jobs\/[^/]+$/, 503, 'tunnel hiccup', 1);
      await buttonByText(wrapper, 'supportBundle.modal.extendBtn').trigger('click');
      await flush();
      expect(wrapper.find('[role="alert"]').text()).toContain('supportBundle.modal.extendFailed');
      expect(wrapper.find('[role="alert"] code').text()).toContain('tunnel hiccup');
      expect(hasButton(wrapper, 'supportBundle.modal.extendBtn')).toBe(true);

      await buttonByText(wrapper, 'supportBundle.modal.extendBtn').trigger('click');
      await flush();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(requests('PATCH', /\/jobs\//).some((c) => (c.data as { spec?: { activeDeadlineSeconds?: number } }).spec?.activeDeadlineSeconds)).toBe(true);
    });

    it('moves the focus from Abort to Download when the bundle is ready, and to Close on an error', async() => {
      const host = document.createElement('div');

      document.body.appendChild(host);
      statuses = [new Error('503'), READY];
      const wrapper = await mountModal(undefined, host);

      await startRun(wrapper);
      expect(document.activeElement?.textContent?.trim()).toBe('supportBundle.modal.abortBtn');
      await poll();
      await poll();
      await flush();
      expect(document.activeElement?.tagName).toBe('A');
      expect(document.activeElement?.textContent?.trim()).toBe('supportBundle.modal.downloadBtn');
      wrapper.unmount();

      statuses = [{
        ...READY, Error: true, ErrorMessage: 'boom'
      }];
      const second = await mountModal(undefined, host);

      await startRun(second);
      await poll();
      await flush();
      expect(document.activeElement?.textContent?.trim()).toBe('supportBundle.modal.closeBtn');
      host.remove();
    });

    it('shows the options as one labelled group, with the details in tooltips', async() => {
      const wrapper = await mountModal();
      const group = wrapper.find('.options');

      expect(group.attributes('role')).toBe('group');
      expect(group.attributes('aria-label')).toBe('supportBundle.modal.options');
      const boxes = wrapper.findAllComponents({ name: 'Checkbox' });

      expect(boxes.map((b) => b.props('labelKey'))).toStrictEqual([
        'supportBundle.modal.tolerations', 'supportBundle.modal.debugLogs', 'supportBundle.modal.supportconfig'
      ]);
      expect(boxes.map((b) => b.props('tooltipKey'))).toStrictEqual([
        'supportBundle.modal.tolerationsTooltip', 'supportBundle.modal.debugLogsTooltip', 'supportBundle.modal.supportconfigHelp'
      ]);
    });

    it('shows the collector image as a line until the user chooses to change it', async() => {
      const wrapper = await mountModal();

      expect(inputByKey(wrapper, 'supportBundle.modal.image')).toBeUndefined();
      expect(wrapper.text()).toContain(`supportBundle.modal.imageLine{"image":"${ DEFAULT_IMAGE }"}`);
      await wrapper.find('.image-change').trigger('click');
      await flush();
      expect(inputByKey(wrapper, 'supportBundle.modal.image')?.props('value')).toBe(DEFAULT_IMAGE);
      expect(wrapper.find('.image-line').exists()).toBe(false);
    });
  });

  describe('supportconfig option', () => {
    const envOfJob = () => Object.fromEntries((jobs()[0].spec.template.spec.containers[0].env).map((e) => [e.name, e.value]));
    const checkbox = (wrapper: VueWrapper) => {
      const box = wrapper.findAllComponents({ name: 'Checkbox' }).find((c) => c.props('labelKey') === 'supportBundle.modal.supportconfig');

      if (!box) {
        throw new Error('no supportconfig checkbox');
      }

      return box;
    };

    afterEach(() => {
      sessionSupportconfig.value = false;
    });

    it('is off by default and does not ask the manager for supportconfig', async() => {
      const wrapper = await mountModal();

      expect(checkbox(wrapper).props('value')).toBe(false);
      await startRun(wrapper);
      expect(envOfJob().SUPPORT_BUNDLE_NODE_SUPPORTCONFIG).toBeUndefined();
    });

    it('passes the choice to the run and remembers it when the dialog is opened again', async() => {
      const wrapper = await mountModal();

      checkbox(wrapper).vm.$emit('update:value', true);
      await flush();
      await startRun(wrapper);
      expect(envOfJob().SUPPORT_BUNDLE_NODE_SUPPORTCONFIG).toBe('true');
      expect(envOfJob().SUPPORT_BUNDLE_NODE_TIMEOUT).toBe('35m');

      const again = await mountModal();

      expect(checkbox(again).props('value')).toBe(true);
    });
  });

  describe('collector image', () => {
    it('prefixes the default image with the system default registry', async() => {
      registry.value = 'registry.example.com/';
      const wrapper = await mountModal();

      expect((await imageInput(wrapper)).props('value')).toBe(`registry.example.com/${ imagePath(DEFAULT_IMAGE) }`);
      await startRun(wrapper);
      expect(jobs()[0].spec.template.spec.containers[0].image).toBe(`registry.example.com/${ imagePath(DEFAULT_IMAGE) }`);
    });

    it('says when the default image comes from the system default registry', async() => {
      registry.value = 'mirror.local:5000';
      const wrapper = await mountModal();

      expect(wrapper.text()).toContain(`supportBundle.modal.imageFromRegistry{"image":"mirror.local:5000/${ imagePath(DEFAULT_IMAGE) }"}`);
      (await imageInput(wrapper)).vm.$emit('update:value', 'other.io/kit:1');
      await flush();
      expect(wrapper.text()).not.toContain('supportBundle.modal.imageFromRegistry');
    });

    it('keeps the default image for a public system default registry, and says nothing', async() => {
      registry.value = 'registry.rancher.com';
      const wrapper = await mountModal();

      expect((await imageInput(wrapper)).props('value')).toBe(DEFAULT_IMAGE);
      expect(wrapper.text()).not.toContain('supportBundle.modal.imageFromRegistry');
      await startRun(wrapper);
      expect(jobs()[0].spec.template.spec.containers[0].image).toBe(DEFAULT_IMAGE);
    });

    it('names the rewritten image and the Advanced field when it cannot be pulled', async() => {
      registry.value = 'mirror.local:5000';
      fake.options.jobController = true;
      fake.options.unpullable = (img) => img.startsWith('mirror.local:5000/');
      fake.addNode('n1');
      const wrapper = await mountModal();

      await startRun(wrapper);
      // An image pull failure is retried once by the runner before it counts.
      await jest.advanceTimersByTimeAsync(21000);
      await flush();
      await jest.advanceTimersByTimeAsync(10000);
      await flush();
      expect(wrapper.find('.banner-error').text()).toContain('supportBundle.modal.diagnosis.imagePull');
      expect(wrapper.text()).toContain(`supportBundle.modal.imagePullRewritten{"image":"mirror.local:5000/${ imagePath(DEFAULT_IMAGE) }"}`);
    });

    it('gives no registry hint for an image pull failure of a chosen image', async() => {
      fake.options.jobController = true;
      fake.options.unpullable = () => true;
      fake.addNode('n1');
      const wrapper = await mountModal();

      await startRun(wrapper);
      // An image pull failure is retried once by the runner before it counts.
      await jest.advanceTimersByTimeAsync(21000);
      await flush();
      await jest.advanceTimersByTimeAsync(10000);
      await flush();
      expect(wrapper.find('.banner-error').text()).toContain('supportBundle.modal.diagnosis.imagePull');
      expect(wrapper.text()).not.toContain('supportBundle.modal.imagePullRewritten');
    });

    it('follows a registry setting that loads after the dialog opened', async() => {
      const wrapper = await mountModal();
      const input = await imageInput(wrapper);

      expect(input.props('value')).toBe(DEFAULT_IMAGE);
      registry.value = 'mirror.example.com';
      await flush();
      expect(input.props('value')).toBe(`mirror.example.com/${ imagePath(DEFAULT_IMAGE) }`);
    });

    it('keeps an image the user edited when the registry setting changes', async() => {
      registry.value = 'mirror.example.com';
      const wrapper = await mountModal();
      const input = await imageInput(wrapper);

      input.vm.$emit('update:value', 'quay.io/me/kit:1');
      await flush();
      registry.value = 'other.example.com';
      await flush();
      expect(input.props('value')).toBe('quay.io/me/kit:1');
      await startRun(wrapper);
      expect(jobs()[0].spec.template.spec.containers[0].image).toBe('quay.io/me/kit:1');
    });

    it('falls back to the default image when the field is cleared', async() => {
      const wrapper = await mountModal();

      (await imageInput(wrapper)).vm.$emit('update:value', '   ');
      await flush();
      await startRun(wrapper);
      expect(jobs()[0].spec.template.spec.containers[0].image).toBe(DEFAULT_IMAGE);
    });
  });

  describe('access check', () => {
    it('asks the cluster on open and allows a start with full access', async() => {
      const wrapper = await mountModal();

      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'x');
      expect(requests('POST', SSAR).length).toBeGreaterThan(10);
      expect(wrapper.find('.banner-error').exists()).toBe(false);
      expect(buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled')).toBeUndefined();
    });

    it('explains missing rights and disables Start', async() => {
      fake.options.access = (a) => a.resource !== 'clusterrolebindings';
      const wrapper = await mountModal();

      expect(wrapper.find('.banner-error').text()).toBe('supportBundle.modal.noAccess{"missing":"supportBundle.modal.permission.createClusterRoleBindings, supportBundle.modal.permission.deleteClusterRoleBindings"}');
      expect(buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled')).toBeDefined();
      expect(untranslatedText(wrapper)).toBe('');
    });

    it('still allows a start when access cannot be checked', async() => {
      fake.fail('POST', new RegExp(`^${ SSAR }$`), 503, 'tunnel down');
      const wrapper = await mountModal();

      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'x');
      expect(wrapper.find('.banner-error').exists()).toBe(false);
      expect(buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled')).toBeUndefined();
    });
  });

  it('flags invalid namespace names and disables Start', async() => {
    const wrapper = await mountModal();

    wrapper.findComponent({ name: 'LabeledSelect' }).vm.$emit('update:value', ['team-app', 'Bad_NS']);
    await flush();
    expect(wrapper.find('.text-error').text()).toBe('supportBundle.modal.invalidNamespaces{"list":"Bad_NS"}');
    expect(buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled')).toBeDefined();

    wrapper.findComponent({ name: 'LabeledSelect' }).vm.$emit('update:value', ['team-app']);
    await flush();
    expect(wrapper.find('.text-error').exists()).toBe(false);
    await startRun(wrapper);
    expect(jobs()).toHaveLength(1);
  });

  describe('a run', () => {
    it('goes start -> collecting -> ready and offers the bundle as a plain link with the run token', async() => {
      statuses = [
        {
          Progress: 40, Phase: 'cluster bundle', Error: false
        },
        {
          Progress: 100, Phase: 'done', Error: false, FileName: 'bundle-x.zip', FileSize: 2048
        },
      ];
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(jobs()).toHaveLength(1);
      expect(wrapper.text()).toContain('supportBundle.modal.keepOpen');
      expect(hasButton(wrapper, 'supportBundle.modal.abortBtn')).toBe(true);
      expect(wrapper.findComponent({ name: 'AsyncButton' }).exists()).toBe(false);

      await poll();
      expect(wrapper.text()).toContain('supportBundle.modal.phase.clusterBundle');
      expect(wrapper.find('[role="progressbar"]').attributes('aria-valuenow')).toBe('40');
      expect(wrapper.find('[role="progressbar"]').attributes('aria-label')).toBe('supportBundle.modal.progress');
      expect(wrapper.find('[role="progressbar"] .graph-circle').attributes('data-percentage')).toBe('0.4');
      expect(wrapper.find('[role="progressbar"] .graph-circle').text()).toBe('40%');
      expect(wrapper.findComponent({ name: 'GraphCircle' }).props()).toMatchObject({
        showText: true, primaryStrokeColor: 'var(--success)', secondaryStrokeColor: 'var(--border)'
      });
      // The circle sits above the phase text.
      expect(wrapper.find('.running').html().indexOf('graph-circle')).toBeLessThan(wrapper.find('.running').html().lastIndexOf('supportBundle.modal.phase.clusterBundle'));

      await poll();
      expect(wrapper.find('.banner-success').exists()).toBe(true);
      expect(wrapper.text()).toContain('supportBundle.modal.readyText');
      expect(wrapper.text()).toContain('supportBundle.modal.archive{"name":"bundle-x.zip","size":"2 KB"}');
      expect(wrapper.text()).toContain('supportBundle.modal.deadline');
      expect(hasButton(wrapper, 'supportBundle.modal.closeBtn')).toBe(true);

      const job = jobs()[0];
      const secret = Array.from(fake.objects.entries()).find(([k]) => k.includes('/secrets/'))?.[1] as K8sObj & { stringData: { token: string } };
      const token = secret.stringData.token;
      const link = wrapper.find('a.btn');

      expect(token).toMatch(/^[0-9a-f]{32}$/);
      expect(link.attributes('href')).toBe(`${ BASE }/api/v1/namespaces/${ nsOf(job) }/services/http:${ job.metadata?.name }:8080/proxy/bundle?token=${ token }`);
      // The status polls send the token as a header, not in the URL.
      const statusCall = requests('GET', /\/proxy\/status$/)[0];

      expect(statusCall.headers['X-Support-Bundle-Token']).toBe(token);
      expect(statusCall.query.get('token')).toBeNull();
      expect(link.attributes('download')).toBe('bundle-x.zip');
      expect(link.text()).toBe('supportBundle.modal.downloadBtn');
      // No download through the store: the browser follows the link.
      expect(requests('GET', /\/proxy\/bundle/)).toHaveLength(0);
    });

    it('warns about credential-shaped strings the manager scan found', async() => {
      statuses = [{ ...READY, SecretScanFindings: 2 } as BundleStatus];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      expect(wrapper.find('.banner-warning').text()).toContain('supportBundle.modal.secretFindings{"count":2}');
    });

    it('lists nodes whose data could not be collected', async() => {
      statuses = [{ ...READY, NodeErrors: ['wk3: agent pod evicted'] } as BundleStatus];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      const banner = wrapper.findAll('.banner-warning').map((b) => b.text()).join(' ');

      expect(banner).toContain('supportBundle.modal.nodeErrors{"count":1}');
      expect(banner).toContain('wk3: agent pod evicted');
    });

    it('keeps a finished bundle one hour longer on request', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      const button = wrapper.findAll('button').find((b) => b.text() === 'supportBundle.modal.extendBtn');

      expect(button).toBeDefined();
      await button?.trigger('click');
      await flush();
      const patch = requests('PATCH', /\/jobs\//).pop();

      expect(patch?.data).toStrictEqual({ spec: { activeDeadlineSeconds: expect.any(Number) } });
      expect(wrapper.text()).toContain('supportBundle.modal.deadline');
    });

    it('shows the archive name without a size when the collector reports none', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      expect(wrapper.text()).toContain('supportBundle.modal.archiveNoSize{"name":"b.zip"}');
    });

    it('renders no hard-coded English while collecting and when ready', async() => {
      statuses = [
        {
          Progress: 10, Phase: 'unknown phase', Error: false
        },
        {
          Progress: 50, Phase: 'node bundle', Error: false
        },
        {
          Progress: 100, Phase: 'done', Error: false, FileName: 'b.zip', FileSize: 3 * 1024 * 1024
        },
      ];
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(untranslatedText(wrapper)).toBe('');
      await poll();
      // An unknown phase is shown as the generic waiting text, not verbatim.
      expect(wrapper.text()).not.toContain('unknown phase');
      expect(wrapper.text()).toContain('supportBundle.modal.status.waiting');
      expect(untranslatedText(wrapper)).toBe('');
      await poll();
      expect(wrapper.text()).toContain('supportBundle.modal.phase.nodeBundle');
      await poll();
      expect(wrapper.find('.banner-success').exists()).toBe(true);
      expect(untranslatedText(wrapper)).toBe('');
    });

    it('moves focus to the abort button once started', async() => {
      const wrapper = await mountModal(undefined, document.body);

      await startRun(wrapper);
      expect(document.activeElement?.textContent?.trim()).toBe('supportBundle.modal.abortBtn');
    });

    it('announces every state in a persistent live region', async() => {
      statuses = [new Error('503'), READY];
      const wrapper = await mountModal();
      const live = () => wrapper.find('[role="status"][aria-live="polite"]');

      expect(live().exists()).toBe(true);
      expect(live().text()).toBe('');
      await startRun(wrapper);
      expect(live().text()).toBe('supportBundle.modal.status.waiting');
      await poll();
      await poll();
      expect(live().text()).toBe('supportBundle.modal.status.ready');
      expect(live().classes()).toContain('sr-only');
    });
  });

  describe('errors', () => {
    it('shows a failed start as a translated error with the cluster message, and allows a retry', async() => {
      const runJobs = new RegExp(`^/apis/batch/v1/namespaces/${ RUN_NS_PREFIX }[^/]+/jobs$`);

      fake.fail('POST', runJobs, 500, 'admission webhook denied', 1);
      const wrapper = await mountModal();

      await startRun(wrapper);
      const banner = wrapper.find('.banner-error');

      expect(banner.text().startsWith('supportBundle.modal.error.start')).toBe(true);
      expect(banner.find('code.detail').text()).toMatch(new RegExp(`^POST /apis/batch/v1/namespaces/${ RUN_NS_PREFIX }[a-z0-9]+/jobs: admission webhook denied \\(HTTP 500\\)$`));
      expect(wrapper.text()).toContain('supportBundle.modal.retryText');
      expect(wrapper.find('[role="status"]').text()).toBe('supportBundle.modal.error.start');
      // The failed start left nothing behind.
      expect(leftovers()).toStrictEqual([]);

      await startRun(wrapper);
      expect(wrapper.text()).toContain('supportBundle.modal.keepOpen');
    });

    it('explains a start the cluster refused', async() => {
      fake.forbid('POST', /\/clusterroles$/, 1);
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(wrapper.find('.banner-error').text().startsWith('supportBundle.modal.error.forbidden')).toBe(true);
    });

    it('renders error details as text, not markup', async() => {
      statuses = [{
        Progress: 0, Phase: 'init', Error: true, ErrorMessage: '<img src=x onerror=alert(1)>'
      }];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      const banner = wrapper.find('.banner-error');

      expect(banner.text()).toBe('supportBundle.modal.error.collector <img src=x onerror=alert(1)>');
      expect(banner.find('img').exists()).toBe(false);
    });

    it('translates a collector error without a message', async() => {
      statuses = [{
        Progress: 0, Phase: 'init', Error: true
      }];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      expect(wrapper.find('.banner-error').text()).toBe('supportBundle.modal.error.collector');
      expect(wrapper.find('.banner-error code').exists()).toBe(false);
      expect(untranslatedText(wrapper)).toBe('');
    });

    it('shows a timeout as a translated message, even when the status request hangs', async() => {
      const wrapper = await mountModal();

      fake.hang('GET', /\/proxy\/status$/);
      await startRun(wrapper);
      await jest.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
      await flush();
      expect(wrapper.find('.banner-error').text()).toBe('supportBundle.modal.error.timeout');
      expect(fake.hung.length).toBeGreaterThan(0);
    });

    it('shows the translated diagnosis while the manager does not answer', async() => {
      const wrapper = await mountModal();

      await startRun(wrapper);
      // Grace period is 20s. The Job exists but has no pod yet.
      await jest.advanceTimersByTimeAsync(21000);
      await flush();
      expect(wrapper.find('.banner-error').exists()).toBe(false);
      expect(wrapper.text()).toContain('supportBundle.modal.diagnosis.podPending');
      expect(untranslatedText(wrapper)).toBe('');
    });

    it('fails at once, naming each node, when no node can run the collector', async() => {
      fake.options.jobController = true;
      fake.addNode('n1', { os: 'windows' });
      fake.addNode('n2', { ready: false });
      const wrapper = await mountModal();

      await startRun(wrapper);
      const banner = wrapper.find('.banner-error');

      expect(banner.text().startsWith('supportBundle.modal.error.noNode')).toBe(true);
      expect(banner.find('code.detail').text()).toBe('n1: windows; n2: NotReady');
      expect(jobs()).toHaveLength(0);
    });

    it('shows the scheduler message after the translated diagnosis', async() => {
      fake.options.jobController = true;
      // Ready and schedulable, but with a taint the collector does not tolerate.
      fake.addNode('n1', { taints: [{ key: 'node.kubernetes.io/out-of-service', effect: 'NoSchedule' }] });
      const wrapper = await mountModal();

      await startRun(wrapper);
      await jest.advanceTimersByTimeAsync(21000);
      await flush();
      expect(wrapper.text()).toContain('supportBundle.modal.diagnosis.unschedulable 0/1 nodes are available');
    });

    it('shows a translated error when the collector Job is gone', async() => {
      const wrapper = await mountModal();

      await startRun(wrapper);
      Array.from(fake.objects.keys()).filter((k) => k.includes('/jobs/')).forEach((k) => fake.objects.delete(k));
      await jest.advanceTimersByTimeAsync(21000);
      await flush();
      expect(wrapper.find('.banner-error').text()).toBe('supportBundle.modal.diagnosis.jobGone');
      expect(untranslatedText(wrapper)).toBe('');
    });
  });

  describe('another collection is running', () => {
    it('explains it, offers to replace it instead of Start, and replaces it on request', async() => {
      seedOtherRun();
      const wrapper = await mountModal();

      await startRun(wrapper);
      const banner = wrapper.find('.banner-error');

      expect(banner.text()).toContain('supportBundle.modal.error.busy');
      expect(banner.find('code.detail').text()).toBe('rancher-bundle-other (2026-01-01T00:00:00Z)');
      expect(wrapper.text()).toContain('supportBundle.modal.busyText');
      expect(hasButton(wrapper, 'supportBundle.modal.startBtn')).toBe(false);
      expect(requests('DELETE')).toHaveLength(0);

      await buttonByText(wrapper, 'supportBundle.modal.replaceBtn').trigger('click');
      await flush();
      expect(fake.has(`${ JOBS }/${ MANAGER_PREFIX }other`)).toBe(false);
      expect(jobs()).toHaveLength(1);
      expect(wrapper.text()).toContain('supportBundle.modal.keepOpen');
    });

    it('closing after the refusal removes nothing', async() => {
      seedOtherRun();
      const wrapper = await mountModal();

      await startRun(wrapper);
      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      expect(requests('DELETE')).toHaveLength(0);
      expect(fake.has(`${ JOBS }/${ MANAGER_PREFIX }other`)).toBe(true);
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
    });
  });

  describe('closing', () => {
    it('Cancel on the untouched form closes without touching the cluster', async() => {
      const wrapper = await mountModal();

      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      expect(requests('DELETE')).toHaveLength(0);
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('Close in the ready state removes everything the run created and closes', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      expect(leftovers().length).toBeGreaterThan(0);
      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      expect(leftovers()).toStrictEqual([]);
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('stays open with a warning when the cleanup fails, and Close anyway closes', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      fake.forbid('DELETE', /^\/api\/v1\/namespaces\//);
      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      expect(mockStore.commit).not.toHaveBeenCalled();
      const warning = wrapper.find('.banner-warning');

      expect(warning.text()).toContain('supportBundle.modal.error.cleanup');
      expect(warning.find('code.detail').text()).toMatch(/^namespace: DELETE .*\(HTTP 403\)$/);
      expect(wrapper.find('[role="status"]').text()).toBe('supportBundle.modal.error.cleanup');

      const deletes = requests('DELETE').length;

      await buttonByText(wrapper, 'supportBundle.modal.closeAnywayBtn').trigger('click');
      await flush();
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
      // Closing anyway does not try again.
      expect(requests('DELETE')).toHaveLength(deletes);
      wrapper.unmount();
      await flush();
      expect(requests('DELETE')).toHaveLength(deletes);
    });

    it('gives up waiting for a cleanup the cluster never answers after 20 s', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      fake.hang('DELETE', /./);
      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      expect(buttonByText(wrapper, 'supportBundle.modal.closeBtn').attributes('disabled')).toBeDefined();
      await jest.advanceTimersByTimeAsync(19000);
      await flush();
      expect(wrapper.find('.banner-warning').exists()).toBe(false);
      await jest.advanceTimersByTimeAsync(1000);
      await flush();
      expect(wrapper.find('.banner-warning').text()).toContain('supportBundle.modal.error.cleanup');
      expect(mockStore.commit).not.toHaveBeenCalled();
      await buttonByText(wrapper, 'supportBundle.modal.closeAnywayBtn').trigger('click');
      await flush();
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
    });

    // Bug: a timed-out cleanup shows the word "Error" as the cluster's detail, because the timer
    // rejects with `new Error('')` and errorText() falls back to the error's name
    // (SupportBundleModal.vue:227 with bundle-manager.ts:306).
    it('shows no detail when the cleanup timed out', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      fake.hang('DELETE', /./);
      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await jest.advanceTimersByTimeAsync(20000);
      await flush();
      expect(wrapper.find('.banner-warning code').exists()).toBe(false);
    });

    it('ESC during a run does not close; ESC on the form does', async() => {
      const running = await mountModal();

      await startRun(running);
      await running.trigger('keydown', { key: 'Escape' });
      await flush();
      expect(mockStore.commit).not.toHaveBeenCalled();
      expect(requests('DELETE')).toHaveLength(0);
      expect(running.text()).toContain('supportBundle.modal.keepOpen');

      const form = await mountModal();

      await form.trigger('keydown', { key: 'Escape' });
      await flush();
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
    });

    it('Abort during a run removes everything, closes and stops polling', async() => {
      const wrapper = await mountModal();

      await startRun(wrapper);
      await buttonByText(wrapper, 'supportBundle.modal.abortBtn').trigger('click');
      await flush();
      expect(leftovers()).toStrictEqual([]);
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
      const polls = statusPolls();

      await poll();
      await poll();
      expect(statusPolls()).toBe(polls);
    });

    it('Abort while deploying waits for the deployment, then removes everything', async() => {
      const job = deferred<void>();

      holdUntil = (p) => (p.method === 'POST' && p.url.endsWith('/jobs') ? job.promise : undefined);
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(wrapper.text()).toContain('supportBundle.modal.status.starting');
      const abortAt = fake.calls.length;

      await buttonByText(wrapper, 'supportBundle.modal.abortBtn').trigger('click');
      await flush();
      // Nothing is deleted while the deployment is still in progress, and the dialog stays open.
      expect(fake.calls.slice(abortAt).filter((c) => c.method === 'DELETE')).toHaveLength(0);
      expect(mockStore.commit).not.toHaveBeenCalled();
      expect(buttonByText(wrapper, 'supportBundle.modal.abortBtn').attributes('disabled')).toBeDefined();

      job.resolve();
      await flush();
      const after = fake.calls.slice(abortAt);
      const firstDelete = after.findIndex((c) => c.method === 'DELETE');

      expect(firstDelete).toBeGreaterThanOrEqual(0);
      expect(after.slice(firstDelete).filter((c) => c.method === 'POST' || c.method === 'PATCH')).toHaveLength(0);
      expect(leftovers()).toStrictEqual([]);
      expect(mockStore.commit).toHaveBeenCalledWith('modal/closeModal');
      await poll();
      expect(statusPolls()).toBe(0);
    });

    it('cleans up once when unmounted during a run, and stops polling', async() => {
      const wrapper = await mountModal();

      await startRun(wrapper);
      wrapper.unmount();
      await flush();
      expect(jobDeletes()).toBe(1);
      expect(leftovers()).toStrictEqual([]);
      const polls = statusPolls();

      await poll();
      expect(statusPolls()).toBe(polls);
    });

    it('unmounting while deploying waits for the deployment, then removes everything', async() => {
      const job = deferred<void>();

      holdUntil = (p) => (p.method === 'POST' && p.url.endsWith('/jobs') ? job.promise : undefined);
      const wrapper = await mountModal();

      await startRun(wrapper);
      wrapper.unmount();
      await flush();
      job.resolve();
      await flush();
      expect(leftovers()).toStrictEqual([]);
    });

    it('does not clean up a second time when unmounted after or during Close', async() => {
      statuses = [READY];
      const closed = await mountModal();

      await startRun(closed);
      await poll();
      await buttonByText(closed, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      expect(jobDeletes()).toBe(1);
      closed.unmount();
      await flush();
      expect(jobDeletes()).toBe(1);

      const closing = await mountModal();

      await startRun(closing);
      await poll();
      await buttonByText(closing, 'supportBundle.modal.closeBtn').trigger('click');
      closing.unmount();
      await flush();
      expect(jobDeletes()).toBe(2);
    });

    it('does not clean up when unmounted from the untouched form', async() => {
      const wrapper = await mountModal();

      wrapper.unmount();
      await flush();
      expect(requests('DELETE')).toHaveLength(0);
    });
  });

  describe('page unload', () => {
    let fetchMock: jest.Mock;
    const realFetch = globalThis.fetch;

    beforeEach(() => {
      fetchMock = jest.fn(() => Promise.resolve({}));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    const pagehide = () => window.dispatchEvent(new Event('pagehide'));

    it('removes the run with keepalive requests when the page goes away during a run', async() => {
      const wrapper = await mountModal();

      pagehide();
      expect(fetchMock).not.toHaveBeenCalled();
      await startRun(wrapper);
      pagehide();
      const job = jobs()[0];

      expect(fetchMock.mock.calls.map((c) => c[0])).toStrictEqual([
        `${ BASE }/apis/rbac.authorization.k8s.io/v1/clusterroles/${ job.spec.template.spec.containers[0].env.find((e) => e.name === 'SUPPORT_BUNDLE_NAME')?.value?.replace('rancher-bundle-', 'support-bundle-manager-') }`,
        `${ BASE }/api/v1/namespaces/${ nsOf(job) }`,
      ]);
      expect(fetchMock.mock.calls[0][1]).toStrictEqual(expect.objectContaining({ method: 'DELETE', keepalive: true }));
    });

    it('stops listening once the dialog is closed', async() => {
      statuses = [READY];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      await buttonByText(wrapper, 'supportBundle.modal.closeBtn').trigger('click');
      await flush();
      pagehide();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('timeouts checked against each other', () => {
    const startDisabled = (wrapper: VueWrapper) => buttonByText(wrapper, 'supportBundle.modal.startBtn').attributes('disabled') !== undefined;

    it('marks a timeout shorter than node timeout + 5 min, says so in one line, and disables Start', async() => {
      const wrapper = await mountModal();

      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'x');
      expect(startDisabled(wrapper)).toBe(false);
      expect(wrapper.find('.times-line').exists()).toBe(false);
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 20);
      const line = wrapper.find('.times-line');

      expect(line.text()).toBe('supportBundle.modal.timeoutBelowNode{"min":35}');
      expect(line.attributes('role')).toBe('alert');
      expect(line.classes()).toContain('text-error');
      expect(unitInput(wrapper, 'supportBundle.modal.timeoutLabel').attributes('status')).toBe('error');
      expect(unitInput(wrapper, 'supportBundle.modal.timeoutLabel').attributes('aria-invalid')).toBe('true');
      expect(startDisabled(wrapper)).toBe(true);
      await setInput(wrapper, 'supportBundle.modal.nodeTimeoutLabel', 10);
      expect(wrapper.find('.times-line').exists()).toBe(false);
      expect(startDisabled(wrapper)).toBe(false);
    });

    it('says how long the bundle is kept when the six-hour cap cuts the expiration', async() => {
      const wrapper = await mountModal();

      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'x');
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 300);
      await setInput(wrapper, 'supportBundle.modal.expirationLabel', 120);
      const line = wrapper.find('.times-line');

      expect(line.text()).toBe('supportBundle.modal.expirationCapped{"minutes":60}');
      expect(line.classes()).toContain('text-muted');
      expect(startDisabled(wrapper)).toBe(false);
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 400);
      expect(wrapper.find('.times-line').text()).toBe('supportBundle.modal.timeoutTooLong{"max":355}');
      expect(startDisabled(wrapper)).toBe(true);
    });

    it('raises Harvester\'s shipped timeout of 10 min to what its node timeout needs', async() => {
      const SETTINGS = '/apis/harvesterhci.io/v1beta1/settings';

      fake.seed(SETTINGS, {
        metadata: { name: 'support-bundle-timeout' }, default: '10', value: ''
      } as K8sObj);
      fake.seed(SETTINGS, {
        metadata: { name: 'support-bundle-node-collection-timeout' }, default: '30', value: ''
      } as K8sObj);
      const wrapper = await mountModal();

      expect(unitInput(wrapper, 'supportBundle.modal.timeoutLabel').props('value')).toBe(35);
      expect(wrapper.find('.times-line').exists()).toBe(false);
    });
  });

  describe('accessibility details', () => {
    it('marks an empty description invalid only after the field was left, without a new line', async() => {
      const wrapper = await mountModal();
      const field = () => inputByKey(wrapper, 'supportBundle.modal.descriptionLabel') as NonNullable<ReturnType<typeof inputByKey>>;
      const lines = wrapper.findAll('p').length;

      expect(field().attributes('aria-invalid')).toBeUndefined();
      // Shell's LabeledInput shows a rule named `required` after a blur.
      const rules = (field().vm.$attrs.rules || []) as Array<((v: unknown) => string | undefined) & { name: string }>;

      expect(rules.map((r) => r.name)).toStrictEqual(['required']);
      expect(rules[0]('')).toBe('supportBundle.modal.descriptionRequired');
      expect(rules[0]('why')).toBeUndefined();
      field().vm.$emit('blur');
      await flush();
      expect(field().attributes('aria-invalid')).toBe('true');
      expect(field().attributes('status')).toBe('error');
      expect(wrapper.findAll('p')).toHaveLength(lines);
      await setInput(wrapper, 'supportBundle.modal.descriptionLabel', 'why');
      expect(field().attributes('aria-invalid')).toBeUndefined();
    });

    it('hides the progress circle\'s own text from assistive technology', async() => {
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(wrapper.findComponent({ name: 'GraphCircle' }).attributes('aria-hidden')).toBe('true');
      expect(wrapper.find('[role="progressbar"]').attributes('aria-valuetext')).toBeDefined();
    });
  });

  describe('node problems from the kit', () => {
    it('lists the nodes that were not collected, at most 20', async() => {
      const errors = Array.from({ length: 25 }, (_, i) => `Node wk${ i } was not collected: the node is not Ready (NodeStatusUnknown: Kubelet stopped posting node status.)`);

      statuses = [{ ...READY, NodeErrors: errors } as BundleStatus];
      const wrapper = await mountModal();

      await startRun(wrapper);
      await poll();
      const banner = wrapper.findAll('.banner-warning').find((b) => b.text().includes('supportBundle.modal.nodeErrors'));

      expect(banner?.text()).toContain('supportBundle.modal.nodeErrors{"count":20}');
      expect(banner?.findAll('li').map((li) => li.text())).toStrictEqual(errors.slice(0, 20));
      expect(banner?.text()).toContain('Node wk0 was not collected: the node is not Ready (NodeStatusUnknown');
    });
  });

  describe('start errors with their own explanation', () => {
    it('names the Rancher webhook when it does not answer', async() => {
      fake.fail('POST', /^\/api\/v1\/namespaces$/, 500, 'Internal error occurred: failed calling webhook "rancher.cattle.io.namespaces.create-non-kubesystem": connection refused');
      const wrapper = await mountModal();

      await startRun(wrapper);
      const banner = wrapper.find('.banner-error');

      expect(banner.text().startsWith('supportBundle.modal.error.webhook')).toBe(true);
      expect(banner.find('code.detail').text()).toContain('rancher.cattle.io');
      expect(leftovers()).toStrictEqual([]);
    });

    it('explains a refused Pod Security label', async() => {
      fake.fail('POST', /^\/api\/v1\/namespaces$/, 403, 'admission webhook "rancher.cattle.io.namespaces.create-non-kubesystem" denied the request: Unauthorized');
      const wrapper = await mountModal();

      await startRun(wrapper);
      expect(wrapper.find('.banner-error').text().startsWith('supportBundle.modal.error.psaDenied')).toBe(true);
    });

    it('does not promise a restart when the collector node is lost with no retries left', async() => {
      fake.options.jobController = true;
      fake.addNode('n1');
      const wrapper = await mountModal();

      await startRun(wrapper);
      await jest.advanceTimersByTimeAsync(4000);
      await flush();
      // The manager's node goes away and the Job has used all its pods.
      const jobPath = Array.from(fake.objects.keys()).find((k) => /^\/apis\/batch\/v1\/namespaces\/[^/]+\/jobs\/[^/]+$/.test(k)) || '';
      const stored = fake.objects.get(jobPath) as K8sObj & { spec: { backoffLimit: number }; status?: Record<string, unknown> };

      stored.status = { ...(stored.status || {}), failed: stored.spec.backoffLimit };
      const node = fake.objects.get('/api/v1/nodes/n1') as K8sObj & { status: { conditions: Array<{ type: string; status: string }> } };

      node.status.conditions = [{ type: 'Ready', status: 'Unknown' }];
      await jest.advanceTimersByTimeAsync(21000);
      await flush();
      const banner = wrapper.find('.banner-error');

      expect(banner.text().startsWith('supportBundle.modal.error.nodeNotReady')).toBe(true);
      expect(banner.text()).not.toContain('supportBundle.modal.diagnosis.nodeNotReady');
    });
  });

  describe('sweep of abandoned runs on open', () => {
    const OLD = '2026-01-01T00:00:00Z';
    const CR = '/apis/rbac.authorization.k8s.io/v1/clusterroles';

    function seedAbandoned(bundle: string, created = OLD): void {
      const labels = { [CREATED_BY_LABEL]: 'true', [RUN_LABEL]: `rancher-bundle-${ bundle }` };

      fake.seed('/api/v1/namespaces', {
        metadata: {
          name: `${ RUN_NS_PREFIX }${ bundle }`, labels, creationTimestamp: created
        }
      });
      fake.seed(CR, {
        metadata: {
          name: `support-bundle-manager-${ bundle }`, labels, creationTimestamp: created
        }
      });
    }

    it('removes what an abandoned run left, and keeps a start in progress', async() => {
      seedAbandoned('old');
      seedAbandoned('new', new Date().toISOString());
      await mountModal();
      const deleted = requests('DELETE').map((c) => c.path);

      expect(deleted).toContain(`/api/v1/namespaces/${ RUN_NS_PREFIX }old`);
      expect(deleted).toContain(`${ CR }/support-bundle-manager-old`);
      expect(deleted.filter((d) => d.includes('new'))).toStrictEqual([]);
    });

    it('does not sweep for a user who cannot start a collection', async() => {
      fake.options.access = (a) => a.resource !== 'clusterrolebindings';
      seedAbandoned('old');
      await mountModal();
      expect(requests('DELETE')).toHaveLength(0);
    });
  });

  describe('keyboard access to the scrolling body (R3-10)', () => {
    it('is a focusable, named region only while it overflows', async() => {
      const wrapper = await mountModal(undefined, document.body);
      const body = () => wrapper.find('.body-scroll');

      expect(body().attributes('tabindex')).toBeUndefined();
      expect(body().attributes('role')).toBeUndefined();
      Object.defineProperty(body().element, 'scrollHeight', { configurable: true, value: 900 });
      Object.defineProperty(body().element, 'clientHeight', { configurable: true, value: 400 });
      window.dispatchEvent(new Event('resize'));
      await flush();
      expect(body().attributes('tabindex')).toBe('0');
      expect(body().attributes('role')).toBe('region');
      expect(body().attributes('aria-label')).toBe('supportBundle.modal.details');
    });

    it('links the timeout field to the line that explains its error', async() => {
      const wrapper = await mountModal();
      const field = () => unitInput(wrapper, 'supportBundle.modal.timeoutLabel');

      expect(field().attributes('aria-describedby')).toBeUndefined();
      await setInput(wrapper, 'supportBundle.modal.timeoutLabel', 20);
      const id = field().attributes('aria-describedby');

      expect(id).toBeTruthy();
      expect(wrapper.find(`#${ id }`).text()).toBe('supportBundle.modal.timeoutBelowNode{"min":35}');
    });
  });
});

