<script setup lang="ts">
import {
  ref, computed, nextTick, onMounted, onBeforeUnmount, onUpdated, watch
} from 'vue';
import { useStore } from 'vuex';
import { Card } from '@components/Card';
import Banner from '@components/Banner/Banner.vue';
import { Checkbox } from '@components/Form/Checkbox';
import { RcButton } from '@components/RcButton';
import type { RcButtonType } from '@components/RcButton';
import { LabeledInput } from '@components/Form/LabeledInput';
import GraphCircle from '@shell/components/graph/Circle.vue';
import AsyncButton from '@shell/components/AsyncButton.vue';
import LabeledSelect from '@shell/components/form/LabeledSelect.vue';
import UnitInput from '@shell/components/form/UnitInput.vue';
import { formatSi } from '@shell/utils/units';
import { useTranslation } from '../utils/i18n';
import {
  AccessCheck, BundleManagerClient, DEFAULT_EXPIRATION_MINUTES, DEFAULT_IMAGE, DEFAULT_NODE_TIMEOUT_MINUTES, DEFAULT_TIMEOUT_MINUTES,
  SUPPORTCONFIG_NODE_TIMEOUT_MINUTES, checkTimes, computeNamespaces, errorText, invalidNamespaces, isHttpUrl, isRegistryRewrite, resolveImage
} from '../utils/bundle-manager';
import { CollectionRunner, RunSnapshot } from '../utils/collection-runner';
import { sessionSupportconfig } from '../utils/session-options';
import type { TargetCluster } from '../utils/cluster';

// The modal manager also passes `resources` and `registerBackgroundClosing`; keep them off the root element.
defineOptions({ inheritAttrs: false });
const props = defineProps<{ cluster: TargetCluster }>();
const emit = defineEmits(['close']);

const t = useTranslation();
const store = useStore();

/** Where the fields are explained (the tip line under the title). */
const DOCS_URL = 'https://github.com/blebleblee/support-bundle-extension/blob/main/README.md#dialog-fields';

/** How long closing waits for the cleanup before it reports what may be left. */
const CLEANUP_WAIT_MS = 20000;

const PHASE_KEYS: Record<string, string> = {
  init:                'supportBundle.modal.phase.init',
  'cluster bundle':    'supportBundle.modal.phase.clusterBundle',
  'prometheus bundle': 'supportBundle.modal.phase.prometheusBundle',
  'node bundle':       'supportBundle.modal.phase.nodeBundle',
  package:             'supportBundle.modal.phase.package',
  done:                'supportBundle.modal.phase.done',
};
/** Control entries at the top of the namespace list (as in Harvester's support bundle dialog). */
const SELECT_ALL = '__select_all__';
const UNSELECT_ALL = '__unselect_all__';
/** Keys a number input of whole minutes never needs (as Harvester's dialog does). */
const BLOCKED_NUMBER_KEYS = ['e', 'E', '+', '-', '.'];

/** Error codes with their own sentence under `supportBundle.modal.error`; the rest are diagnoses. */
const ERROR_KEYS = ['start', 'collector', 'timeout', 'notAnswering', 'busy', 'invalidNamespace', 'forbidden', 'unschedulable', 'webhook', 'psaDenied', 'nodeNotReady', 'noNode'];

const snapshot = ref<RunSnapshot>({ state: 'idle', progress: 0 });
const selectedNamespaces = ref<string[]>([]);
const clusterNamespaces = ref<string[] | undefined>(undefined);
const isLoadingNamespaces = ref(false);
const access = ref<AccessCheck | null>(null);
const debugLogs = ref(true);
const tolerations = ref(true);
/** Off by default; remembered for this page session only (see session-options). */
const supportconfig = sessionSupportconfig;
const issueUrl = ref('');
const description = ref('');
/** Whole minutes; `null` (empty field) means the default. */
const timeoutMinutes = ref<number | null>(DEFAULT_TIMEOUT_MINUTES);
const expirationMinutes = ref<number | null>(DEFAULT_EXPIRATION_MINUTES);
const nodeTimeoutMinutes = ref<number | null>(DEFAULT_NODE_TIMEOUT_MINUTES);
/** The node timeout before supportconfig raised it, restored when supportconfig is turned off. */
let nodeTimeoutBeforeSupportconfig: number | null | undefined;
const isClosing = ref(false);
/** Set when closing could not remove everything; the next Close closes regardless. */
const cleanupError = ref<string | null>(null);
const abortButton = ref<RcButtonType | null>(null);
const closeButton = ref<RcButtonType | null>(null);
const downloadButton = ref<RcButtonType | null>(null);
/** The collector image is shown as a line; its field appears only when the user wants to change it. */
const editingImage = ref(false);
const imageField = ref<{ focus?:() => void } | null>(null);

async function editImage(): Promise<void> {
  editingImage.value = true;
  await nextTick();
  imageField.value?.focus?.();
}

const registry = computed<string>(() => {
  const setting = store.getters['management/byId']?.('management.cattle.io.setting', 'system-default-registry');

  return setting?.value || '';
});
// Follows the registry setting (which may load after the dialog opens) until the user edits it.
const imageOverride = ref<string | null>(null);
const image = computed<string>({
  get: () => imageOverride.value ?? resolveImage(DEFAULT_IMAGE, registry.value),
  set: (v: string) => {
    imageOverride.value = v;
  }
});

/** The default image moved to the system default registry, while the user has not set another. */
const rewrittenImage = computed(() => (imageOverride.value === null && isRegistryRewrite(registry.value) ? image.value : ''));
/** The image the last start used, when it was the rewritten default. */
const startedRewrittenImage = ref('');
const imagePullHint = computed(() => (snapshot.value.errorCode === 'imagePull' && startedRewrittenImage.value ? t('supportBundle.modal.imagePullRewritten', { image: startedRewrittenImage.value }) : ''));

const client = new BundleManagerClient(props.cluster.id, store);
const runner = new CollectionRunner(client, (s) => {
  snapshot.value = { ...s };
});

const state = computed(() => snapshot.value.state);
const isForm = computed(() => state.value === 'idle');
const isRunning = computed(() => state.value === 'starting' || state.value === 'collecting');
const createdSomething = computed(() => state.value !== 'idle');
const noAccess = computed(() => access.value?.allowed === false);
/** The missing permissions, each in words. */
const missingText = computed(() => (access.value?.missing || []).map((id) => t(`supportBundle.modal.permission.${ id }`)).join(', '));
const badNamespaces = computed(() => invalidNamespaces(selectedNamespaces.value));
const issueUrlInvalid = computed(() => !!issueUrl.value.trim() && !isHttpUrl(issueUrl.value));
const descriptionMissing = computed(() => !description.value.trim());
/** Set once the description field lost the focus: only then is an empty one marked invalid. */
const descriptionTouched = ref(false);
const descriptionInvalid = computed(() => descriptionTouched.value && descriptionMissing.value);
/** Shell's LabeledInput shows a `required` rule's message (an icon in the field) after a blur. */
const descriptionRules = computed(() => [function required(v: unknown): string | undefined {
  return `${ v ?? '' }`.trim() ? undefined : t('supportBundle.modal.descriptionRequired');
}]);
/** Timeout against node timeout, and timeout plus expiration against the six-hour maximum. */
const times = computed(() => checkTimes(timeoutMinutes.value, expirationMinutes.value, nodeTimeoutMinutes.value, supportconfig.value));
const timesText = computed(() => {
  const c = times.value;

  if (c.error === 'timeoutBelowNode') {
    return t('supportBundle.modal.timeoutBelowNode', { min: c.minTimeout });
  }
  if (c.error === 'timeoutTooLong') {
    return t('supportBundle.modal.timeoutTooLong', { max: c.maxTimeout });
  }

  return c.keptMinutes !== undefined ? t('supportBundle.modal.expirationCapped', { minutes: c.keptMinutes }) : '';
});
const canStart = computed(() => !noAccess.value && !badNamespaces.value.length && !issueUrlInvalid.value && !descriptionMissing.value && !times.value.error);

const clusterLabel = computed(() => (props.cluster.id !== props.cluster.name ? `${ props.cluster.name } (${ props.cluster.id })` : props.cluster.name));
const standardNamespaces = computed(() => computeNamespaces(props.cluster.id, [], clusterNamespaces.value));
const namespaceOptions = computed(() => {
  const standard = new Set(standardNamespaces.value);

  return (clusterNamespaces.value || [])
    .filter((ns) => !standard.has(ns))
    .sort((a, b) => a.localeCompare(b))
    .map((ns) => ({ label: ns, value: ns }));
});
const allNamespacesSelected = computed(() => namespaceOptions.value.length > 0 && namespaceOptions.value.every((o) => selectedNamespaces.value.includes(o.value)));
/** The namespaces, headed by "Select all", or "Unselect all" once all of them are selected. */
const namespaceSelectOptions = computed(() => {
  if (!namespaceOptions.value.length) {
    return [];
  }
  const control = allNamespacesSelected.value ? { label: t('supportBundle.modal.unselectAll'), value: UNSELECT_ALL } : { label: t('supportBundle.modal.selectAll'), value: SELECT_ALL };

  return [control, ...namespaceOptions.value];
});

function updateNamespaces(selected: string[] | null): void {
  const values = selected || [];

  if (values.includes(UNSELECT_ALL)) {
    selectedNamespaces.value = [];
  } else if (values.includes(SELECT_ALL)) {
    // Namespaces typed by hand stay.
    const typed = values.filter((v) => v !== SELECT_ALL);

    selectedNamespaces.value = Array.from(new Set([...typed, ...namespaceOptions.value.map((o) => o.value)]));
  } else {
    selectedNamespaces.value = values;
  }
}

/** Whole minutes of at least one, or `null` (the field is then empty and the default applies). */
function toMinutes(value: unknown): number | null {
  if (value === '' || value === null || value === undefined) {
    return null;
  }
  const n = Number(value);

  return Number.isInteger(n) && n >= 1 ? n : null;
}

function onNumberKeydown(e: KeyboardEvent): void {
  if (BLOCKED_NUMBER_KEYS.includes(e.key)) {
    e.preventDefault();
  }
}

const minutesSuffix = (v: number | null, fallback: number) => t('supportBundle.modal.minutes', { count: v ?? fallback });

// supportconfig needs a longer node timeout: show the raised value, and put back the old one when
// supportconfig is turned off again (unless the user changed it meanwhile).
watch(supportconfig, (on) => {
  const current = nodeTimeoutMinutes.value ?? DEFAULT_NODE_TIMEOUT_MINUTES;

  if (on && current < SUPPORTCONFIG_NODE_TIMEOUT_MINUTES) {
    nodeTimeoutBeforeSupportconfig = nodeTimeoutMinutes.value;
    nodeTimeoutMinutes.value = SUPPORTCONFIG_NODE_TIMEOUT_MINUTES;
  } else if (!on && nodeTimeoutBeforeSupportconfig !== undefined) {
    if (nodeTimeoutMinutes.value === SUPPORTCONFIG_NODE_TIMEOUT_MINUTES) {
      nodeTimeoutMinutes.value = nodeTimeoutBeforeSupportconfig;
    }
    nodeTimeoutBeforeSupportconfig = undefined;
  }
}, { immediate: true });

const statusText = computed(() => {
  const s = snapshot.value;

  if (s.state === 'starting') {
    return t('supportBundle.modal.status.starting');
  }
  if (s.waiting) {
    return t(`supportBundle.modal.diagnosis.${ s.waiting.code }`);
  }
  const key = s.phase ? PHASE_KEYS[s.phase] : undefined;

  return key ? t(key) : t('supportBundle.modal.status.waiting');
});
/** The cluster's own words while waiting; not ours to translate, shown as text. */
const statusDetail = computed(() => snapshot.value.waiting?.detail || '');

const errorMessage = computed(() => {
  const code = snapshot.value.errorCode || 'unknown';

  return ERROR_KEYS.includes(code) ? t(`supportBundle.modal.error.${ code }`) : t(`supportBundle.modal.diagnosis.${ code }`);
});

const archiveText = computed(() => {
  const s = snapshot.value;

  if (!s.fileName) {
    return '';
  }

  return s.fileSize ? t('supportBundle.modal.archive', { name: s.fileName, size: formatSi(s.fileSize, { increment: 1024, suffix: 'B' }) }) : t('supportBundle.modal.archiveNoSize', { name: s.fileName });
});

const isExtending = ref(false);
const canExtend = ref(true);
/** The cluster's words when the last extension failed; the button stays for a retry. */
const extendError = ref<string | null>(null);

/** Keeps a finished bundle on the cluster longer, up to the maximum lifetime. */
async function extendDeadline(): Promise<void> {
  isExtending.value = true;
  extendError.value = null;
  try {
    const at = await client.extendDeadline();

    if (at) {
      snapshot.value = { ...snapshot.value, deadlineAt: at };
    } else {
      // Already at the maximum lifetime.
      canExtend.value = false;
    }
  } catch (e) {
    // Often transient (a tunnel hiccup): say so and leave the button for a retry.
    extendError.value = errorText(e);
  } finally {
    isExtending.value = false;
  }
}

const deadlineText = computed(() => {
  const at = snapshot.value.deadlineAt;

  return at ? t('supportBundle.modal.deadline', { time: new Date(at).toLocaleTimeString() }) : '';
});

/** Announced by the persistent live region on every state change. */
const liveText = computed(() => {
  if (cleanupError.value !== null) {
    return t('supportBundle.modal.error.cleanup');
  }
  switch (state.value) {
  case 'ready': return t('supportBundle.modal.status.ready');
  case 'error': return errorMessage.value;
  case 'idle': return '';
  default: return statusText.value;
  }
});

async function loadNamespaces(): Promise<void> {
  isLoadingNamespaces.value = true;
  try {
    // Always ask the target cluster: the dashboard's `cluster` store holds whichever cluster the
    // user is browsing, which is not necessarily this one.
    clusterNamespaces.value = await client.listNamespaces();
  } finally {
    isLoadingNamespaces.value = false;
  }
}

/** Removes the run when the tab is closed or reloaded, where no dialog button is pressed. */
function onPageHide(): void {
  if (createdSomething.value && !isClosing.value) {
    client.beaconCleanup();
  }
}

/** On a Harvester cluster, start from its own support bundle settings, as its dialog does. */
async function loadHarvesterDefaults(): Promise<void> {
  const d = await client.harvesterDefaults().catch(() => undefined);

  if (!d || !isForm.value) {
    return;
  }
  // Only fields the user has not changed yet.
  const timeoutUntouched = timeoutMinutes.value === DEFAULT_TIMEOUT_MINUTES;

  if (d.expirationMinutes && expirationMinutes.value === DEFAULT_EXPIRATION_MINUTES) {
    expirationMinutes.value = d.expirationMinutes;
  }
  if (d.nodeTimeoutMinutes && nodeTimeoutMinutes.value === DEFAULT_NODE_TIMEOUT_MINUTES) {
    nodeTimeoutMinutes.value = supportconfig.value ? Math.max(d.nodeTimeoutMinutes, SUPPORTCONFIG_NODE_TIMEOUT_MINUTES) : d.nodeTimeoutMinutes;
  }
  if (d.timeoutMinutes && timeoutUntouched) {
    // Harvester's own default (10) is shorter than its node timeout (30): a timeout taken from it
    // is raised to the least one that lets node collection finish, so the form starts valid.
    const { minTimeout } = checkTimes(d.timeoutMinutes, expirationMinutes.value, nodeTimeoutMinutes.value, supportconfig.value);

    timeoutMinutes.value = Math.max(d.timeoutMinutes, minTimeout);
  }
  if (d.namespaces && !selectedNamespaces.value.length) {
    // The always-collected ones are collected anyway.
    const standard = new Set(standardNamespaces.value);

    selectedNamespaces.value = d.namespaces.filter((ns) => !standard.has(ns));
  }
}

/** The id of the line under the minute fields, which describes the timeout field while shown. */
const TIMES_LINE_ID = 'support-bundle-times-line';

/**
 * The scrolling body becomes a focusable, named region only while it overflows, so keyboard users
 * can scroll a long list (node problems) where nothing in it takes the focus.
 */
const bodyScroll = ref<HTMLElement | null>(null);
const bodyOverflows = ref(false);

function measureBody(): void {
  const el = bodyScroll.value;
  const overflows = !!el && el.scrollHeight > el.clientHeight + 1;

  if (overflows !== bodyOverflows.value) {
    bodyOverflows.value = overflows;
  }
}

onUpdated(measureBody);

onMounted(() => {
  measureBody();
  window.addEventListener('resize', measureBody);
  loadNamespaces();
  loadHarvesterDefaults();
  client.checkAccess().then((a) => {
    access.value = a;
    // Remove what abandoned runs (a closed browser) left on this cluster: namespaces and cluster
    // RBAC of runs no longer alive. Live runs and starts in progress are kept. Best effort.
    if (a.allowed !== false) {
      client.cleanup({ allRuns: true }).catch(() => undefined);
    }
  });
  window.addEventListener('pagehide', onPageHide);
});

/**
 * The Abort button disappears when a run ends (ready or error). If it had the focus, move it to the
 * main action of the new state, so keyboard users are not left on the page body.
 */
watch(state, async(next, prev) => {
  if (!(prev === 'starting' || prev === 'collecting') || !(next === 'ready' || next === 'error')) {
    return;
  }
  await nextTick();
  if (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body) {
    return;
  }
  (next === 'ready' ? downloadButton.value : closeButton.value)?.focus();
});

async function startCollection(buttonDone?: (ok: boolean) => void, replace = false): Promise<void> {
  cleanupError.value = null;
  extendError.value = null;
  canExtend.value = true;
  startedRewrittenImage.value = rewrittenImage.value;
  const ok = await runner.start({
    extraNamespaces:   selectedNamespaces.value,
    debug:             debugLogs.value,
    tolerations:       tolerations.value,
    supportconfig:     supportconfig.value,
    image:             image.value.trim() || DEFAULT_IMAGE,
    issueUrl:          issueUrl.value.trim() || undefined,
    description:       description.value.trim(),
    timeoutMinutes:    timeoutMinutes.value ?? DEFAULT_TIMEOUT_MINUTES,
    expirationMinutes: expirationMinutes.value ?? DEFAULT_EXPIRATION_MINUTES,
    nodeTimeout:       `${ nodeTimeoutMinutes.value ?? DEFAULT_NODE_TIMEOUT_MINUTES }m`,
    replace,
  });

  buttonDone?.(ok);
  if (ok) {
    // The Start button is gone; keep keyboard focus inside the dialog.
    await nextTick();
    abortButton.value?.focus();
  }
}

function replaceRunning(buttonDone?: (ok: boolean) => void): Promise<void> {
  return startCollection(buttonDone, true);
}

function closeModal(): void {
  window.removeEventListener('pagehide', onPageHide);
  store.commit('modal/closeModal');
  emit('close');
}

/**
 * Every way out of the dialog removes what the run created. If that fails or the cluster does not
 * answer in time, the dialog stays open and says so; pressing Close again closes it anyway (the
 * collector still stops at its deadline).
 */
async function cleanupAndClose(): Promise<void> {
  if (isClosing.value) {
    return;
  }
  if (cleanupError.value !== null || !createdSomething.value) {
    closeModal();

    return;
  }
  isClosing.value = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      runner.abort(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('')), CLEANUP_WAIT_MS);
      })
    ]);
  } catch (e) {
    cleanupError.value = errorText(e);
    isClosing.value = false;

    return;
  } finally {
    clearTimeout(timer);
  }
  snapshot.value = { state: 'idle', progress: 0 };
  closeModal();
}

function onEscape(): void {
  // ESC must not silently abandon a run; aborting is an explicit button.
  if (!isRunning.value) {
    cleanupAndClose();
  }
}

onBeforeUnmount(() => {
  window.removeEventListener('resize', measureBody);
  window.removeEventListener('pagehide', onPageHide);
  // Navigating away without using the dialog's buttons: remove the run, best effort.
  if (createdSomething.value && !isClosing.value && cleanupError.value === null) {
    isClosing.value = true;
    runner.abort().catch(() => undefined);
  } else {
    runner.stop();
  }
});
</script>

<template>
  <div
    class="support-bundle-modal"
    @keydown.esc="onEscape"
  >
    <div
      class="sr-only"
      aria-live="polite"
      role="status"
    >
      {{ liveText }}
    </div>
    <Card :show-highlight-border="false">
      <template #title>
        <h4 class="text-default-text">
          {{ t('supportBundle.modal.title') }}
        </h4>
      </template>

      <template #body>
        <div
          ref="bodyScroll"
          class="body-scroll"
          :tabindex="bodyOverflows ? 0 : undefined"
          :role="bodyOverflows ? 'region' : undefined"
          :aria-label="bodyOverflows ? t('supportBundle.modal.details') : undefined"
        >
          <p class="mb-10">
            {{ t('supportBundle.modal.cluster', { name: clusterLabel }) }}
          </p>

          <Banner
            v-if="!isForm && snapshot.coreOnly"
            color="warning"
            class="mb-10"
            label-key="supportBundle.modal.coreOnly"
          />

          <div v-if="isForm">
            <p class="text-muted mb-10">
              {{ t('supportBundle.modal.description') }}
              {{ t('supportBundle.modal.tip') }}
              <a
                :href="DOCS_URL"
                target="_blank"
                rel="noopener noreferrer"
              >{{ t('supportBundle.modal.tipLink') }}</a>.
            </p>
            <Banner
              v-if="noAccess"
              color="error"
              class="mb-20"
            >
              {{ t('supportBundle.modal.noAccess', { missing: missingText }) }}
            </Banner>
            <Banner
              color="info"
              class="mb-20"
              label-key="supportBundle.modal.sensitive"
            />

            <LabeledInput
              v-model:value="issueUrl"
              class="mb-10"
              label-key="supportBundle.modal.issueUrl"
              type="url"
            />
            <p
              v-if="issueUrlInvalid"
              class="text-error mb-10"
            >
              {{ t('supportBundle.modal.issueUrlInvalid') }}
            </p>
            <LabeledInput
              v-model:value="description"
              class="mb-10"
              label-key="supportBundle.modal.descriptionLabel"
              type="multiline"
              :min-height="60"
              :required="true"
              :rules="descriptionRules"
              :status="descriptionInvalid ? 'error' : undefined"
              :aria-invalid="descriptionInvalid ? 'true' : undefined"
              @blur="descriptionTouched = true"
            />

            <div class="mb-10">
              <LabeledSelect
                :value="selectedNamespaces"
                label-key="supportBundle.modal.namespaces"
                :options="namespaceSelectOptions"
                :multiple="true"
                :searchable="true"
                :taggable="true"
                :clearable="true"
                :loading="isLoadingNamespaces"
                :placeholder="t('supportBundle.modal.namespacesPlaceholder')"
                :tooltip="t('supportBundle.modal.namespacesTooltip', { list: standardNamespaces.join(', ') })"
                @update:value="updateNamespaces"
              />
              <p
                v-if="badNamespaces.length"
                class="text-error mt-5"
              >
                {{ t('supportBundle.modal.invalidNamespaces', { list: badNamespaces.join(', ') }) }}
              </p>
            </div>

            <div :class="timesText ? 'row' : 'row mb-10'">
              <div class="col span-4">
                <UnitInput
                  :value="timeoutMinutes"
                  label-key="supportBundle.modal.timeoutLabel"
                  tooltip-key="supportBundle.modal.timeoutTooltip"
                  :min="1"
                  :placeholder="DEFAULT_TIMEOUT_MINUTES"
                  :suffix="minutesSuffix(timeoutMinutes, DEFAULT_TIMEOUT_MINUTES)"
                  :status="times.error ? 'error' : undefined"
                  :aria-invalid="times.error ? 'true' : undefined"
                  v-bind="timesText ? { 'aria-describedby': TIMES_LINE_ID } : {}"
                  @keydown="onNumberKeydown"
                  @update:value="(v: unknown) => timeoutMinutes = toMinutes(v)"
                />
              </div>
              <div class="col span-4">
                <UnitInput
                  :value="expirationMinutes"
                  label-key="supportBundle.modal.expirationLabel"
                  tooltip-key="supportBundle.modal.expirationTooltip"
                  :min="1"
                  :placeholder="DEFAULT_EXPIRATION_MINUTES"
                  :suffix="minutesSuffix(expirationMinutes, DEFAULT_EXPIRATION_MINUTES)"
                  @keydown="onNumberKeydown"
                  @update:value="(v: unknown) => expirationMinutes = toMinutes(v)"
                />
              </div>
              <div class="col span-4">
                <UnitInput
                  :value="nodeTimeoutMinutes"
                  label-key="supportBundle.modal.nodeTimeoutLabel"
                  tooltip-key="supportBundle.modal.nodeTimeoutTooltip"
                  :min="1"
                  :placeholder="DEFAULT_NODE_TIMEOUT_MINUTES"
                  :suffix="minutesSuffix(nodeTimeoutMinutes, DEFAULT_NODE_TIMEOUT_MINUTES)"
                  @keydown="onNumberKeydown"
                  @update:value="(v: unknown) => nodeTimeoutMinutes = toMinutes(v)"
                />
              </div>
            </div>
            <!-- One line under the row: an error disables Start; the cap note only informs. -->
            <p
              v-if="timesText"
              :id="TIMES_LINE_ID"
              class="times-line mt-5 mb-10"
              :class="times.error ? 'text-error' : 'text-muted'"
              :role="times.error ? 'alert' : undefined"
            >
              <small>{{ timesText }}</small>
            </p>

            <div
              class="options"
              role="group"
              :aria-label="t('supportBundle.modal.options')"
            >
              <Checkbox
                v-model:value="tolerations"
                label-key="supportBundle.modal.tolerations"
                tooltip-key="supportBundle.modal.tolerationsTooltip"
              />
              <Checkbox
                v-model:value="debugLogs"
                label-key="supportBundle.modal.debugLogs"
                tooltip-key="supportBundle.modal.debugLogsTooltip"
              />
              <Checkbox
                v-model:value="supportconfig"
                label-key="supportBundle.modal.supportconfig"
                tooltip-key="supportBundle.modal.supportconfigHelp"
              />
            </div>
            <p
              v-if="supportconfig"
              class="text-muted mt-5"
            >
              <small>{{ t('supportBundle.modal.supportconfigNotice', { min: SUPPORTCONFIG_NODE_TIMEOUT_MINUTES }) }}</small>
            </p>

            <LabeledInput
              v-if="editingImage"
              ref="imageField"
              v-model:value="image"
              class="mt-10"
              label-key="supportBundle.modal.image"
              :sub-label="t('supportBundle.modal.imageHelp')"
            />
            <p
              v-else
              class="image-line text-muted mt-10"
            >
              <small>{{ rewrittenImage ? t('supportBundle.modal.imageFromRegistry', { image }) : t('supportBundle.modal.imageLine', { image }) }}</small>
              <RcButton
                variant="link"
                size="small"
                type="button"
                class="image-change ml-5"
                @click="editImage"
              >
                {{ t('supportBundle.modal.imageChange') }}
              </RcButton>
            </p>
          </div>

          <div
            v-else-if="isRunning"
            class="running"
          >
            <!-- The circle is an unlabelled SVG: the wrapper carries the name and the value. -->
            <div
              class="progress-circle"
              role="progressbar"
              :aria-valuenow="snapshot.progress"
              aria-valuemin="0"
              aria-valuemax="100"
              :aria-valuetext="`${ snapshot.progress }% ${ statusText }`"
              :aria-label="t('supportBundle.modal.progress')"
            >
              <!-- Hidden from assistive technology: its text would repeat the wrapper's value. -->
              <GraphCircle
                aria-hidden="true"
                primary-stroke-color="var(--success)"
                secondary-stroke-color="var(--border)"
                :stroke-width="6"
                :percentage="snapshot.progress / 100"
                :show-text="true"
              />
            </div>
            <p class="mt-10 mb-10">
              {{ statusText }}
              <span v-if="statusDetail">{{ statusDetail }}</span>
            </p>
            <small class="text-muted d-block">{{ t('supportBundle.modal.keepOpen') }}</small>
          </div>

          <div v-else-if="state === 'ready'">
            <Banner
              color="success"
              label-key="supportBundle.modal.status.ready"
            />
            <p class="mt-10">
              {{ t('supportBundle.modal.readyText') }}
            </p>
            <p
              v-if="archiveText"
              class="mt-10"
            >
              <code>{{ archiveText }}</code>
            </p>
            <Banner
              v-if="snapshot.secretFindings"
              color="warning"
              class="mt-10"
            >
              {{ t('supportBundle.modal.secretFindings', { count: snapshot.secretFindings }) }}
            </Banner>
            <Banner
              v-if="snapshot.nodeErrors?.length"
              color="warning"
              class="mt-10"
            >
              <p>{{ t('supportBundle.modal.nodeErrors', { count: snapshot.nodeErrors.length }) }}</p>
              <ul class="mt-5 mb-0">
                <li
                  v-for="(e, i) in snapshot.nodeErrors"
                  :key="i"
                >
                  {{ e }}
                </li>
              </ul>
            </Banner>
            <p
              v-if="deadlineText"
              class="text-muted mt-10"
            >
              {{ deadlineText }}
              <RcButton
                v-if="canExtend"
                variant="link"
                size="small"
                type="button"
                class="ml-5"
                :disabled="isExtending"
                @click="extendDeadline"
              >
                {{ t('supportBundle.modal.extendBtn') }}
              </RcButton>
            </p>
            <p
              v-if="extendError !== null"
              class="text-error mt-5"
              role="alert"
            >
              {{ t('supportBundle.modal.extendFailed') }}
              <code
                v-if="extendError"
                class="detail"
              >{{ extendError }}</code>
            </p>
          </div>

          <div v-else-if="state === 'error'">
            <Banner color="error">
              {{ errorMessage }}
              <template v-if="snapshot.error">
                <br><code class="detail">{{ snapshot.error }}</code>
              </template>
            </Banner>
            <p
              v-if="imagePullHint"
              class="mt-10"
            >
              {{ imagePullHint }}
            </p>
            <p>{{ snapshot.errorCode === 'busy' ? t('supportBundle.modal.busyText') : t('supportBundle.modal.retryText') }}</p>
          </div>

          <Banner
            v-if="cleanupError !== null"
            color="warning"
            class="mt-10"
          >
            {{ t('supportBundle.modal.error.cleanup') }}
            <template v-if="cleanupError">
              <br><code class="detail">{{ cleanupError }}</code>
            </template>
          </Banner>
        </div>
      </template>

      <template #actions>
        <RcButton
          v-if="isRunning && cleanupError === null"
          ref="abortButton"
          variant="secondary"
          type="button"
          :disabled="isClosing"
          @click="cleanupAndClose"
        >
          {{ t('supportBundle.modal.abortBtn') }}
        </RcButton>
        <RcButton
          v-else
          ref="closeButton"
          variant="secondary"
          type="button"
          :disabled="isClosing"
          @click="cleanupAndClose"
        >
          {{ cleanupError !== null ? t('supportBundle.modal.closeAnywayBtn') : t('supportBundle.modal.closeBtn') }}
        </RcButton>

        <AsyncButton
          v-if="(isForm || state === 'error') && snapshot.errorCode !== 'busy'"
          class="ml-10"
          :disabled="!canStart || isClosing"
          :action-label="t('supportBundle.modal.startBtn')"
          @click="startCollection"
        />
        <AsyncButton
          v-if="state === 'error' && snapshot.errorCode === 'busy'"
          class="ml-10"
          :disabled="isClosing"
          :action-label="t('supportBundle.modal.replaceBtn')"
          @click="replaceRunning"
        />

        <!-- A plain link: the browser streams the file with the Rancher session, no size limit. -->
        <RcButton
          v-if="state === 'ready'"
          ref="downloadButton"
          variant="primary"
          class="ml-10"
          left-icon="download"
          :href="client.downloadUrl"
          :download="snapshot.fileName || `support-bundle-${ cluster.id }.zip`"
        >
          {{ t('supportBundle.modal.downloadBtn') }}
        </RcButton>
      </template>
    </Card>
  </div>
</template>

<style lang="scss" scoped>
.running {
  text-align: center;
}

.progress-circle {
  width: 140px;
  height: 140px;
  margin: 0 auto;

  :deep(text) {
    fill: var(--body-text);
  }
}

.detail {
  word-break: break-word;
  white-space: pre-wrap;
}

/* The actions stay on screen however tall the content gets. */
.body-scroll {
  max-height: calc(100vh - 220px);
  overflow-y: auto;
  padding-right: 4px;
}

.options {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
}

.image-line small {
  word-break: break-all;
}
</style>
