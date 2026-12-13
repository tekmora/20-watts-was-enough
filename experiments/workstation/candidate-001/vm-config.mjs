// R38 guest launch constants and network partition rules; R49 commands; R55 VM names and documents; NO_RESULT development code.
import { HarnessError } from './io.mjs';
// VM_ROOT names the pinned guest path.
export const VM_ROOT = '/opt/c001';
// VM_NODE names the pinned guest path.
export const VM_NODE = `${VM_ROOT}/node/bin/node`;
// GUEST names the pinned guest path.
export const GUEST = `${VM_ROOT}/experiments/workstation/candidate-001/guest.mjs`;
// KWOK_WORKDIR names the pinned guest path.
export const KWOK_WORKDIR = '/root/.kwok/clusters/c001';
// ETCD_DATA_DIR names the pinned guest path.
export const ETCD_DATA_DIR = `${KWOK_WORKDIR}/etcd`;
// EFFECTIVE_CONFIG names the pinned guest path.
export const EFFECTIVE_CONFIG = `${VM_ROOT}/effective-config.json`;
// VM_NAME_PATTERN matches the canonical eight-byte hex VM identity (R55).
export const VM_NAME_PATTERN = /^tw-c001-[a-f0-9]{16}$/u;
// VM_DOCUMENT_FILES freezes the per-block host-staged VM document names in prepareVm order (R55).
export const VM_DOCUMENT_FILES = Object.freeze([
  'kwokctl.json',
  'audit-policy.json',
  'nodes.json',
  EFFECTIVE_CONFIG.slice(VM_ROOT.length + 1),
]);

// vmName formats eight identity bytes into a canonical VM_NAME_PATTERN name (R55).
export function vmName(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 8) throw new HarnessError('vm_name', 'eight VM identity bytes required');
  return `tw-c001-${Buffer.from(bytes).toString('hex')}`;
}

// GUEST_COMMANDS freezes the R49/R51 PATH inventory for guest code and host incus exec.
export const GUEST_COMMANDS = Object.freeze([
  'chown', // Debian package: coreutils.
  'dpkg', // Debian package: dpkg.
  'findmnt', // Debian package: util-linux.
  'getconf', // Debian package: libc-bin.
  'hostname', // Debian package: hostname.
  'mkdir', // Debian package: coreutils.
  'mount', // Debian package: mount.
  'nft', // Debian package: nftables.
  'sha256sum', // Debian package: coreutils.
  'stat', // Debian package: coreutils.
  'systemctl', // Debian package: systemd.
  'systemd-run', // Debian package: systemd.
  'tail', // Debian package: coreutils.
  'tar', // Debian package: tar.
  'true', // Debian package: coreutils.
  'unshare', // Debian package: util-linux.
  'useradd', // Debian package: passwd.
]);

// launchArgs constructs or checks the pinned VM boundary (R38/R55).
export function launchArgs(config, name) {
  if (typeof name !== 'string' || !VM_NAME_PATTERN.test(name)) throw new HarnessError('vm_name', 'VM identity');
  const vm = config.vm;
  return ['launch', `images:${vm.image_fingerprint}`, name, '--vm',
    '-c', `limits.cpu=${vm.cpu_count}`, '-c', `limits.memory=${vm.memory_GiB}GiB`,
    '-c', `security.secureboot=${vm.secureboot}`, '-c', `user.tw-c001-owner=${name.slice(8)}`, '-d', `root,size=${vm.root_disk_GiB}GiB`];
}

// clusterArgs constructs or checks the pinned VM boundary.
export function clusterArgs(config) {
  const pin = (name) => `${VM_ROOT}/bin/${name}`;
  return ['create', 'cluster', '--name', 'c001', '--config', `${VM_ROOT}/kwokctl.json`,
    '--runtime', 'binary', '--kubeconfig', `${VM_ROOT}/kubeconfig.yaml`,
    '--disable-kube-scheduler', '--disable-qps-limits', '--kube-audit-policy', `${VM_ROOT}/audit-policy.json`,
    '--kube-apiserver-binary', pin('kube-apiserver'), '--kube-controller-manager-binary', pin('kube-controller-manager'),
    '--kube-scheduler-binary', pin('kube-scheduler'), '--kwok-controller-binary', pin('kwok'), '--etcd-binary', pin('etcd'),
    '--extra-args', 'kwok-controller=manage-all-nodes=true',
    '--extra-args', `kube-apiserver=audit-log-path=${VM_ROOT}/audit.jsonl`,
    '--extra-args', 'kube-apiserver=audit-log-mode=blocking',
    '--extra-args', 'kube-apiserver=audit-log-maxbackup=0',
    '--extra-args', 'kube-apiserver=audit-log-maxsize=0',
    '--timeout', `${config.bounds.block_setup_s}s`, '--wait', '60s'];
}

// kwokConfig constructs or checks the pinned VM boundary.
export function kwokConfig() {
  return { apiVersion: 'config.kwok.x-k8s.io/v1alpha1', kind: 'KwokctlConfiguration',
    options: { kubectlBinary: `${VM_ROOT}/bin/kubectl` } };
}

// schedulerConfig constructs or checks the pinned VM boundary.
export function schedulerConfig(config, kubeconfig = `${VM_ROOT}/kubeconfig.yaml`) {
  const s = config.scheduler;
  return { apiVersion: s.api_version, kind: 'KubeSchedulerConfiguration',
    clientConnection: { kubeconfig, qps: s.qps_requests_s, burst: s.burst_requests },
    leaderElection: { leaderElect: true, leaseDuration: `${s.lease_duration_s}s`,
      renewDeadline: `${s.renew_deadline_s}s`, retryPeriod: `${s.retry_period_s}s`,
      resourceLock: 'leases', resourceName: s.lease_name, resourceNamespace: s.lease_namespace },
    profiles: [{ schedulerName: s.profile }] };
}

// nftRule isolates a replica UID across a bounded, unique destination port set (R38).
export function nftRule(uid, ports) {
  if (!Number.isInteger(uid) || uid < 2001 || uid > 2004) throw new HarnessError('partition', 'replica UID required');
  if (!Array.isArray(ports) || ports.length < 1 || ports.length > 8 || new Set(ports).size !== ports.length) {
    throw new HarnessError('partition', '1..8 unique ports required');
  }
  if (ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) throw new HarnessError('partition', 'invalid port');
  return `add table inet c001\nadd chain inet c001 output { type filter hook output priority -10; policy accept; }\nadd rule inet c001 output meta skuid ${uid} tcp dport { ${ports.join(', ')} } drop\n`;
}

// holderUid constructs or checks the pinned VM boundary.
export function holderUid(identity, replicas) {
  const match = typeof identity === 'string' && identity.match(/^c001-s([1-4])_/u);
  if (!match || Number(match[1]) > replicas) throw new HarnessError('partition_holder', 'unmapped lease holder');
  return 2000 + Number(match[1]);
}

// armUnits supplies one bounded, canonical launch and counters order for every arm.
export function armUnits(arm, replicas) {
  if (!['A0', 'A1', 'A2', 'A3', 'A3f', 'A4', 'A4-noctx', 'A4-nogate'].includes(arm)
    || ![1, 2, 4].includes(replicas)) throw new HarnessError('arm', 'unknown arm or replica count');
  const units = [];
  if (arm.startsWith('A4')) units.push({ role: 'aggregator', index: 0 });
  if (arm !== 'A0') for (let index = 0; index < 4; index += 1) units.push({ role: 'agent', index });
  for (let index = 1; index <= replicas; index += 1) units.push({ role: 'replica', index });
  return units;
}
