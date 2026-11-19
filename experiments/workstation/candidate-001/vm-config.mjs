import { HarnessError } from './io.mjs';
export const VM_ROOT = '/opt/c001';
export const VM_NODE = `${VM_ROOT}/node/bin/node`;
export const GUEST = `${VM_ROOT}/experiments/workstation/candidate-001/guest.mjs`;
export const KWOK_WORKDIR = '/root/.kwok/clusters/c001';
export const ETCD_DATA_DIR = `${KWOK_WORKDIR}/etcd`;
export const EFFECTIVE_CONFIG = `${VM_ROOT}/effective-config.json`;

export function launchArgs(config, name) {
  if (!/^tw-c001-[a-f0-9]{16}$/u.test(name)) throw new HarnessError('vm_name', 'VM identity');
  const vm = config.vm;
  return ['launch', `images:${vm.image_fingerprint}`, name, '--vm',
    '-c', `limits.cpu=${vm.cpu_count}`, '-c', `limits.memory=${vm.memory_GiB}GiB`,
    '-c', `security.secureboot=${vm.secureboot}`, '-c', `user.tw-c001-owner=${name.slice(8)}`, '-d', `root,size=${vm.root_disk_GiB}GiB`];
}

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

export function kwokConfig() {
  return { apiVersion: 'config.kwok.x-k8s.io/v1alpha1', kind: 'KwokctlConfiguration',
    options: { kubectlBinary: `${VM_ROOT}/bin/kubectl` } };
}

export function schedulerConfig(config, kubeconfig = `${VM_ROOT}/kubeconfig.yaml`) {
  const s = config.scheduler;
  return { apiVersion: s.api_version, kind: 'KubeSchedulerConfiguration',
    clientConnection: { kubeconfig, qps: s.qps_requests_s, burst: s.burst_requests },
    leaderElection: { leaderElect: true, leaseDuration: `${s.lease_duration_s}s`,
      renewDeadline: `${s.renew_deadline_s}s`, retryPeriod: `${s.retry_period_s}s`,
      resourceLock: 'leases', resourceName: s.lease_name, resourceNamespace: s.lease_namespace },
    profiles: [{ schedulerName: s.profile }] };
}

export function nftRule(uid, port) {
  if (!Number.isInteger(uid) || uid < 2001 || uid > 2004 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError('partition', 'UID or API port');
  }
  return `add table inet c001\nadd chain inet c001 output { type filter hook output priority -10; policy accept; }\nadd rule inet c001 output meta skuid ${uid} tcp dport ${port} drop\n`;
}

export function holderUid(identity, replicas) {
  const match = typeof identity === 'string' && identity.match(/^c001-s([1-4])_/u);
  if (!match || Number(match[1]) > replicas) throw new HarnessError('partition_holder', 'unmapped lease holder');
  return 2000 + Number(match[1]);
}
