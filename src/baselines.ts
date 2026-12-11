import { MainReferences, Reference } from './git';
import { DefaultBase, Session } from './model';

export interface BaseOption { label: string; description?: string; source?: DefaultBase; chooseCommit?: boolean; enterReference?: boolean }
const branchSource = (reference: Reference): DefaultBase => ({ kind: 'branch', ref: reference.ref, label: reference.name });
export function baselineOptions(references: MainReferences, saved?: DefaultBase, allBranches = false): BaseOption[] {
  const preferred = saved || (references.preferred && branchSource(references.preferred));
  const candidates = allBranches ? references.branches : [references.localMain, references.remoteMain].filter((item): item is Reference => !!item);
  const sources = candidates.map(branchSource);
  if (preferred && !sources.some(source => source.kind === preferred.kind && source.ref === preferred.ref)) sources.unshift(preferred);
  sources.sort((a, b) => Number(b.kind === preferred?.kind && b.ref === preferred.ref) - Number(a.kind === preferred?.kind && a.ref === preferred.ref));
  const items: BaseOption[] = sources.map(source => {
    const local = source.ref.startsWith('refs/heads/');
    const prefix = source.kind === 'commit' ? '指定提交' : allBranches ? (local ? '本地分支' : '远端分支') :
      source.ref === references.localMain?.ref ? '本地主分支' : source.ref === references.remoteMain?.ref ? '远端主分支' : (local ? '本地分支' : '远端分支');
    const active = source.kind === preferred?.kind && source.ref === preferred.ref;
    return {
      label: prefix + ' · ' + (source.kind === 'commit' ? source.ref.slice(0, 10) : source.label),
      description: active ? (saved ? '本仓库默认' : '自动默认') : undefined,
      source
    };
  });
  items.push({ label: '选择一个提交…', description: '搜索提交记录或输入 SHA', chooseCommit: true });
  return items;
}

const forkSuffix = ' 的分叉基点';
/** Choices for moving the current CR to another base: every branch except its own, its source branch first. */
export function rebaseOptions(references: MainReferences, saved: DefaultBase | undefined, session: Session): BaseOption[] {
  const items = baselineOptions(references, saved, true).filter(item => !item.chooseCommit && item.source?.ref !== session.branch?.key);
  const origin = session.label.endsWith(forkSuffix) ? session.label.slice(0, -forkSuffix.length) : undefined;
  const index = items.findIndex(item => item.source?.kind === 'branch' && item.source.label === origin);
  if (index >= 0) items.unshift({ ...items.splice(index, 1)[0], description: '当前 CR 的来源' });
  items.push({ label: '选择一个提交…', description: '搜索提交记录或输入 SHA', chooseCommit: true },
    { label: '输入分支、标签或其他引用…', description: '直接使用它指向的提交，不取共同祖先', enterReference: true });
  return items;
}
