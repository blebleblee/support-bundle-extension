# Rancher Support Bundle UI Extension

A Rancher UI Extension that adds a **Generate Support Bundle** action to the Rancher Dashboard. It collects a Harvester-style support bundle from any Rancher-managed cluster (the Rancher management cluster, downstream RKE2/K3s, hosted EKS/AKS/GKE, guest clusters on Harvester). Harvester clusters themselves are left out: Harvester has its own support bundle, under Support in its UI using [`support-bundle-kit`](https://github.com/blebleblee/support-bundle-kit). The bundle can be replayed offline with `support-bundle-kit simulator`, so `kubectl get` and `kubectl logs` work as they would on the live cluster.

---

## What it does

- **Where the action appears**
  - Cluster Explorer: a header button for the cluster being explored.
  - Cluster Management: the row menu (`⋮`) of each cluster. Provisioning clusters are resolved to their management cluster ID; a cluster that is still being provisioned has the action disabled.
- **What is collected**
  - All cluster-scoped resources.
  - All resources and pod logs (current, previous and init containers) in these namespaces:
    - every cluster: `default`, `kube-system`, `cattle-system`, `cattle-fleet-system`, `cattle-impersonation-system`, `cert-manager`;
    - the Rancher management cluster (`local`) also: `fleet-default`, `fleet-local`, `cattle-fleet-local-system`, `cattle-fleet-clusters-system`, `cattle-global-data`, `cattle-provisioning-capi-system`, `cattle-capi-system`, `cattle-turtles-system`, `cattle-ui-plugin-system`, `cattle-resources-system`, `local` and the `c-*` cluster namespaces;
    - only namespaces that exist are requested, and you can add any others in the dialog.
  - Node diagnostics from every Linux node: kernel and service journals (rke2, k3s, kubelet, containerd, rancher-system-agent...), redacted `/etc/rancher` configuration, processes, disk, memory, network and container state. Harvester nodes get the same light collection plus their Harvester release information; the full Harvester collector and SUSE `supportconfig` run only when the manager is in Harvester mode or started with `--node-supportconfig` (see the kit's `docs/manager-options.md`).
  - Optional (**Run supportconfig**): SUSE `supportconfig` on every node where it is installed (SLE Micro, SLES). Off by default and remembered only while the page stays open. It is heavy (several minutes per node, CPU and IO), the agents mount the host read-write for that run so it can write its archive under `/var/log`, and the node collection limit is raised to 35 minutes. Its archive is added as-is, without redaction or secret scan, so review it before sharing.
- **What is not collected**
  - Secrets, Rancher API tokens, cluster registration tokens (Rancher and Fleet), SAML tokens, auth provider configurations (`authconfigs`), users (which held password hashes before Rancher 2.12), RKE1 node templates, `ext.cattle.io` tokens, kubeconfigs and cloud credentials, and Fleet `contents`.
  - Values of keys that look like credentials (`password`, `token`, `secretKey`...) are masked, including environment variables and `--flag=value` arguments with such names, passwords inside URLs, and cloud-init `userData`. Helm values embedded in HelmChart, Fleet and App resources are stripped, and Rancher's applied-object annotations and RKE2 `additionalManifest` are replaced with `***`.
  - Logs and resources can still contain sensitive data. Review a bundle before sharing it.

> **Collector image.** The RKE2/Rancher node collectors and the hardening described here live in the [support-bundle-kit fork](https://github.com/blebleblee/support-bundle-kit) (`master`, commit `442b20fe`); they are being proposed upstream as opt-in options. The default image (`DEFAULT_IMAGE` in `pkg/support-bundle/utils/bundle-manager.ts`) is a build of that code for amd64 and arm64, pinned by digest: `ghcr.io/blebleblee/support-bundle-kit:v1.1.1-dev.24-442b20fe@sha256:6715755d31a377fa5336dcc2acb27d70cdac2cc17768f33eb70df87dc2df4ad0`. The fork's `fork-image` workflow builds it (see the kit's `docs/development.md`); update `DEFAULT_IMAGE` with the digest it prints. For air-gapped clusters, mirror the image under the same repository path in Rancher's `system-default-registry`, which the dialog then uses automatically and names in its collector image line, or set any image with **Change** on that line. A `system-default-registry` of `registry.rancher.com`, `registry.suse.com` or Docker Hub is a public source, not a mirror, so the default image is not moved there.

---

## Dialog fields

The dialog follows Harvester's **Generate a Support Bundle** dialog. It starts from the defaults below.

| Field | Default | What it does |
|---|---|---|
| Issue URL | empty | Optional link to the issue the bundle is for (http or https). Stored in the bundle's metadata (`--issue-url`). |
| Description | required | What the bundle is for. Stored in the bundle's metadata (`--description`). |
| Namespaces | none | Namespaces collected in addition to the ones always collected (listed in the field's tooltip). The first entry selects all of them, or unselects all once they are selected. |
| Timeout | 50 min | Time allowed for the collection. When it runs out, the run stops with a timed-out error and the collector is removed. It must be at least the node timeout + 5 min (cluster data and packaging), and at most 355 min; otherwise the field is marked and Start is disabled. |
| Expiration | 30 min | Time a finished bundle stays for download after the timeout. The collector's Job deadline is timeout + expiration, at most 6 h; when the two add up to more, a line under the fields says how long the bundle is actually kept. **Keep it one hour longer** extends it up to that limit. |
| Node Timeout | 30 min | Time allowed for collecting logs and configuration on the nodes. At least 35 min while supportconfig runs. |

Under the fields, one row of options (details in their tooltips): **Include tainted nodes** (tolerate tainted control-plane and etcd nodes; on by default), **Verbose logs** (on by default) and **Run supportconfig** (off). The collector image is shown as one line with a **Change** link that opens its field. Minute fields take whole minutes only; an empty field uses the default. The dialog body scrolls on small screens, so its buttons always stay visible.

## Footprint and safety

Each run has its own namespace and names (`<id>` below), so two runs, or two browser tabs, never touch each other's objects, and nothing of a run lives in `cattle-system`.

| Object | Scope | Lifetime |
|---|---|---|
| Namespace `support-bundle-<id>` (Pod Security `privileged`, labelled as ours) | cluster | Deleted when the dialog closes, on tab close (keepalive request), and, once the run is no longer alive, when any dialog opens on the cluster or a run starts. The dialog does not wait for it to finish terminating |
| Job `supportbundle-manager-<id>` (manager pod) | run namespace | Stops after the deadline (timeout + expiration, 80 min by default, extendable to 6 h, `activeDeadlineSeconds`), deleted 10 min later (`ttlSecondsAfterFinished`) |
| Secret `support-bundle-token-<id>` (the run's access token), Service `supportbundle-manager-<id>`, ServiceAccount, Role/RoleBinding `support-bundle-manager-<id>` | run namespace | Owned by the Job, and removed with the namespace |
| ClusterRole `support-bundle-manager-<id>` (read only) and its ClusterRoleBinding | cluster | The role is owned by the namespace and owns the binding, so deleting either the namespace or the role removes both. A leftover binding points at a deleted ServiceAccount and grants nothing |
| Agent DaemonSet `supportbundle-agent-rancher-bundle-<id>` | run namespace | Removed by the manager after node collection, and with the namespace |

- **Why a namespace per run.** The manager may create the node agent DaemonSet, and a DaemonSet can run pods with any ServiceAccount of its namespace. In `cattle-system` that would include `rancher` (cluster-admin), so a compromised manager or a stolen token could become cluster-admin. In its own namespace there is no ServiceAccount but its own (read only) and `default` (no rights).
- **Order of a start.** The namespace first, then the Job, created suspended so other dialogs already see a start in progress, then the token Secret, the ClusterRole (owned by the namespace), the ServiceAccount, Role, RoleBinding and Service (owned by the Job) and the ClusterRoleBinding (owned by the ClusterRole). Only then is the Job started. A start that fails at any point deletes the namespace and the ClusterRole, which removes everything.
- **Pod Security.** The run namespace carries `pod-security.kubernetes.io/enforce|audit|warn=privileged`, because the node agents need hostPID and a hostPath mount. If the cluster rejects that anyway (an admission policy, or a PSA configuration that ignores namespace labels), the dialog says "Pod Security admission rejected the collector pod" with the cluster's message.
- **Rancher webhook.** Rancher's validating webhook (`rancher-webhook` in `cattle-system`) checks every namespace created, and refuses all of them while it is down. A start then fails with a message that names the webhook; check that its pod runs, and try again. There is deliberately no fallback to `cattle-system`: the manager there could start its agent DaemonSet as one of Rancher's cluster-admin ServiceAccounts (see above). The webhook also lets only users with `updatepsa` on projects set Pod Security labels; the dialog checks that permission when it opens.
- **Abandoned runs.** A browser crash leaves the run until its deadline. The Job then stops and removes its namespaced objects; the empty namespace and the ClusterRole (with a binding that grants nothing) are removed when a dialog next opens on that cluster, or by the next run. Runs still alive and starts younger than five minutes are never swept, except by **Stop it and start a new collection**. The run's ServiceAccount may delete exactly its own namespace, ClusterRole and ClusterRoleBinding (RBAC `resourceNames`), so a collector that removes its run at the deadline needs no further rights.
- **Upgrading from 0.3.** Runs of 0.3 lived in `cattle-system`. The busy check still sees them, and the cleanup of every run still removes them (Jobs, Services, ServiceAccounts, Roles, RoleBindings and agent DaemonSets labelled as ours), as well as the fixed-name objects of versions before 0.2.
- **Air-gapped clusters with a private registry.** A pull secret in `cattle-system` does not apply to the run namespace, which is new for every run. Either mirror the collector image under Rancher's `system-default-registry` in a registry that allows anonymous pulls from the nodes, or configure the registry credentials on the nodes themselves (RKE2/K3s `registries.yaml`, which containerd uses for every pod). The kit's `--registry-secret` flag cannot help, because the secret would have to exist in a namespace created a moment before.
- The manager's read access lists core resources explicitly: no Secrets, no `nodes/proxy`, and no `pods/exec`, `attach` or `portforward`. For other API groups the extension reads the cluster's API discovery (aggregated on Kubernetes 1.30+, otherwise one request per group, at most eight at a time) and grants only listable top-level resources, without subresources and without the excluded types (credentials, per-user attributes and preferences, OIDC clients). It never grants `*`, and never `watch`: the manager only gets and lists. Groups that do not answer are skipped. If discovery fails entirely, only core resources are collected and the dialog says so.
- In its own namespace the manager may create, list and delete DaemonSets (its node agents) and read pods. It has no access to Secrets anywhere.
- The bundle download and the agents' node uploads need a per-run token. It reaches the manager through the run's Secret, not the Job spec. The status polls send it as the `X-Support-Bundle-Token` header; only the download link carries it in the query string, because a plain browser download cannot send headers. Custom images built from older kit code ignore it, and their endpoints stay open on the pod network while the run lives.
- A collection already running on the cluster is not replaced silently: the dialog names it and asks first. Only a real run counts: an active Job `supportbundle-manager-<id>` of bundle `rancher-bundle-<id>` in a namespace `support-bundle-<id>` labelled as ours, so a labelled Job elsewhere cannot fake a busy cluster. Cleanup likewise removes only namespaces named `support-bundle-<id>` and cluster RBAC named `support-bundle-manager-<id>` that carry our label.
- If a run's namespace cannot be deleted (for example an admission webhook blocks it), the cleanup deletes the collector Job, its token Secret, Service, ServiceAccount, Role and RoleBinding one by one, so the bundle is not served until the deadline, and says what is left. Such a run no longer counts as running.
- A finished bundle stays on the cluster only while the dialog is open, until timeout + expiration have passed (80 min by default). **Keep it one hour longer** extends that, up to six hours in total. If another run, an administrator or the deadline removes it first, the dialog says so within 30 s instead of offering a dead download link.
- The collector scans the bundle for strings that look like credentials (`secret-scan.txt` in the bundle). The dialog warns when it finds any, so check the bundle before sharing it.
- Optional application namespaces (monitoring, logging, Longhorn, NeuVector, Gatekeeper, Istio, Elemental, Harvester) are added automatically when they exist on the cluster.
- Every way out of the dialog (Close, Cancel, Abort, navigating away, closing the tab) removes the run. If removal fails or the cluster does not answer within 20 s, the dialog says so instead of closing. Clicking outside the dialog does nothing, and ESC never abandons a running collection.
- With **Include tainted nodes** on (the default), agents tolerate every taint, so etcd-only and tainted control-plane nodes are included; with it off, nodes with taints they do not tolerate are skipped and named. They run only on Linux nodes, with a small request (64 MiB of memory) and a memory limit, so a node almost fully allocated by VMs still runs them. They mount the host read-only (recursively where the cluster supports it). Nodes that are not Ready or under disk or PID pressure get no agent (memory pressure alone does not stop them). Nodes whose agent cannot be scheduled within 5 minutes are left out and listed in `bundleGenerationError.log`. Node collection gives up after the node timeout, and a bundle with partial node data is still produced.
- The manager is pinned to the Linux nodes that are Ready, not cordoned and under no pressure when the run starts, so it never lands on a dead node. It tolerates the control-plane and etcd taints and those nodes' own taints, never the `node.kubernetes.io/*` condition taints. It has resource limits and an emptyDir for the bundle (10 GiB cap).
- Every API call has a 30 s timeout. If the manager does not answer, the dialog asks the cluster why: unschedulable, image pull failure, PodSecurity rejection, Job failure, or a node that went NotReady. It stops with that reason. A manager that is Running but unreachable for 5 minutes (CNI or tunnel trouble), or that no node will schedule for 10 minutes, also ends the run. When no node can run the manager at all (every Linux node not Ready, cordoned or under pressure), the start fails at once and names each node's problem. When the manager's pod is deleted or its node drained, the run ends with "The collector stopped before the bundle was finished" instead of waiting. A bundle is offered for download only while the run's namespace and Job still exist.
- **Broken clusters.** A cluster with dead or unhealthy nodes still gets a bundle. Nodes that are not Ready, or under disk or PID pressure, get no agent: the collector skips them and the dialog names each one, for example "Node wk3 was not collected: the node is not Ready (...)" (at most 20 lines; all of them are in `bundleGenerationError.log`). Every healthy node is still collected. Pods of a run that sit on a dead node never finish terminating on their own; the cleanup force-deletes them (only in the run's own namespaces), so the namespace can go. The kit's `scripts/test-broken-cluster` reproduces this on a disposable cluster (fake not-Ready and DiskPressure nodes, cordoned and tainted nodes) and checks the bundle and the cleanup.
- All traffic goes through Rancher's authenticated `/k8s/clusters/<id>` proxy. No NodePorts, LoadBalancers or ingresses are created.
- Only Rancher administrators and the owners of a cluster (Standard Users included) get the action for that cluster: a bundle holds the cluster's data, and from the local cluster also Rancher's own. Cluster members and project members do not; on their clusters the header button is disabled. Ownership is read from Rancher, which gives cluster owners `update` on the cluster and members only `get`. As a second gate, the cluster itself must allow the collection: it creates and deletes a namespace and cluster RBAC, and grants read access to every resource (which needs holding it, or `escalate` and `bind`). The dialog checks each of these when it opens and names what is missing.

---

## Architecture

```
Rancher Dashboard (browser)
  └─ SupportBundleModal.vue  ── CollectionRunner (poll /status, diagnose, deadline)
       │  BundleManagerClient  (management/request, /k8s/clusters/<id>/...)
       │   1. access check, busy check, create Namespace support-bundle-<id>,
       │      suspended Job, token Secret, ClusterRole, owned SA/Role/RoleBinding/
       │      Service, ClusterRoleBinding, unsuspend
       │   2. poll  .../namespaces/support-bundle-<id>/services/http:supportbundle-manager-<id>:8080/proxy/status
       │      (token in the X-Support-Bundle-Token header)
       │   3. GET   .../proxy/bundle?token=<run token>  (browser download link)
       │   4. delete the namespace and the ClusterRole on close
       ▼
Target cluster, namespace support-bundle-<id>
  ├─ manager pod (Job): cluster resources, pod logs, packaging
  └─ agent DaemonSet: node logs and configuration, uploaded to the manager
```

---

## Development

Requires Node.js 24+ and Yarn 1.22+.

```bash
yarn install
yarn lint          # must be clean
yarn test:ci       # Jest unit tests
yarn build-pkg support-bundle
```

Compiled assets are written to `dist-pkg/support-bundle-<version>/`.

CI runs in GitHub Actions (`.github/workflows/`):

- `ci.yml`: lint, unit tests and `build-pkg` on every push to `main` and on pull requests.
- `release.yml`: on a tag `vX.Y.Z` that matches `pkg/support-bundle/package.json`, builds the
  extension catalog image for amd64 and arm64 and pushes
  `ghcr.io/blebleblee/ui-extension-support-bundle-extension:X.Y.Z` with the workflow's own token. A version is never overwritten.

---

## Installation into Rancher

### Option A: Extension catalog image (recommended)

The catalog image is public, so no pull secret is needed.

1. Rancher → **Extensions** → `⋮` → **Manage Extension Catalogs** → **Import Extension Catalog**.
2. Image: `ghcr.io/blebleblee/ui-extension-support-bundle-extension:0.5.0`, then **Load**.
   Rancher starts a small catalog server in `cattle-ui-plugin-system` and adds the
   `ui-extension-support-bundle-extension-charts` repository.
3. **Extensions** → **Available** → **Support Bundle** → `⋮` → **Install**.
4. Reload the page. For Rancher administrators and cluster owners, **Generate Support Bundle**
   appears in the cluster header and in the Cluster Management row menu (not for Harvester clusters).

If the card does not appear, the repository may have been fetched before the catalog server was
ready; Rancher retries after about five minutes, or refresh the repository under
**Manage Repositories**.

**Upgrading.** A catalog image serves one version. To upgrade, uninstall the old catalog under
**Manage Extension Catalogs** (row `⋮` → **Uninstall**; this also removes the installed extension),
reload the page, import the new image, and install the extension again from **Available**. Runs in
progress are not affected: they belong to the cluster, not to the dialog code.

For an air-gapped Rancher, mirror the catalog image and the collector image (see
[Collector image](#what-it-does)) and import the catalog from your mirror.

### Option B: `UIPlugin` custom resource

Serve the compiled `dist-pkg/support-bundle-<version>/` files over HTTP:

```bash
python3 -m http.server 8088 --bind 0.0.0.0
```

```yaml
apiVersion: catalog.cattle.io/v1
kind: UIPlugin
metadata:
  name: support-bundle
  namespace: cattle-ui-plugin-system
spec:
  plugin:
    name: support-bundle
    version: 0.4.5
    endpoint: "http://<server-host-ip>:8088"
    noCache: false
    noAuth: true
    metadata:
      catalog.cattle.io/rancher-version: ">= 2.10.0-0"
      catalog.cattle.io/ui-extensions-version: ">= 3.0.0 < 4.0.0"
```

```bash
kubectl get uiplugin -n cattle-ui-plugin-system support-bundle -o jsonpath='{.status}'
# {"cacheState":"cached","observedGeneration":1,"ready":true}
```

### Option C: Developer load

1. `yarn serve-pkgs` (serves on `https://127.0.0.1:4500`).
2. Rancher → **Extensions** → `⋮` → **Developer Load**.
3. Enter `https://127.0.0.1:4500/support-bundle-0.4.5/support-bundle-0.4.5.umd.min.js` and click **Load**.

---

## Offline simulation

```bash
unzip supportbundle_<id>_<timestamp>.zip -d /tmp/bundle

support-bundle-kit simulator \
  --bundle-path /tmp/bundle/supportbundle_<id>_<timestamp> \
  --sim-home /tmp/sim \
  --reset

export KUBECONFIG=/tmp/sim/admin.kubeconfig
kubectl get nodes -o wide
kubectl get pods -A
kubectl -n cattle-system logs <rancher-pod>
kubectl -n support-bundle-node-info get nodeconfig <node> -o yaml
kubectl -n support-bundle-node-info logs <node> -c <log, e.g. kernel or rke2-server>
kubectl get failedobjects -A      # objects the simulator could not load, with the reason
```

---

## Repositories

- Extension: <https://github.com/blebleblee/support-bundle-extension>
- Collector and simulator: <https://github.com/blebleblee/support-bundle-kit> (fork of <https://github.com/rancher/support-bundle-kit>)
