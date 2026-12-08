import type { ReactNode } from 'react';
import type { InboxItem } from '@/api/object-index';
import type { InboxGroup as Group } from '@/lib/inbox-groups';
import { statusLabel } from '@/lib/status-vocabulary';
import { KIND_LABELS, ObjectChip, ObjectLink, statusMark } from './object-link';
import { StatusMark } from './status-mark';
import { Disclosure } from './ui/disclosure';
import { FieldDescription } from './ui/field';
import { formatObjectVersion } from '@/lib/format';
import { displayLibraryText } from '@/features/library-import/api';

/** 共性原因只展示一次；展开后每个对象保留独立入口、所属、版本和状态。 */
export function InboxGroup({ group, action }: { group: Group; action?: (item: InboxItem) => ReactNode }) {
  const manufacturerMissing = group.title.includes('厂家资料缺项');
  return <Disclosure
    className="inbox-group"
    data-inbox-count={group.items.length}
    title={<span className="inbox-group-heading"><b>{group.title}{manufacturerMissing ? ` · ${group.items.length} 项` : ''}</b><FieldDescription>{manufacturerMissing ? `${group.items.slice(0, 3).map(item => item.title).join('、')}${group.items.length > 3 ? '…' : ''}` : group.reason ? displayLibraryText(group.reason) : '原因未提供'}</FieldDescription></span>}
    meta={<span className="inbox-group-open">{manufacturerMissing ? '查看全部' : '逐个查看'}</span>}
  >
    <ul>{group.items.map((item, index) => <li key={`${item.object.kind}:${item.object.id}:${index}`}>
      <span className="inbox-group-object"><ObjectLink card={item.object}>{item.title}</ObjectLink><span className="muted">{KIND_LABELS[item.object.kind]}{item.object.parent && <> · <ObjectChip card={{ ...item.object.parent, status: { code: '', label: '' } }} status={false} /></>}</span></span>
      {item.object.version && <span className="muted">{formatObjectVersion(item.object.version, item.object.subtype === 'rule')}</span>}
      {action?.(item) ?? <StatusMark kind={statusMark(item.object.status.code)} label={statusLabel(item.object.status.code, item.object.status.label)} detail={item.object.status.reason || undefined} />}
    </li>)}</ul>
  </Disclosure>;
}
