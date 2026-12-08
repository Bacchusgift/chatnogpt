/** 操作记录：管理员做过的每个操作（谁、什么时候、做了什么、成功还是失败）。 */

import { useEffect, useState } from 'react';
import { Alert, Table, Tag, Tooltip, Typography } from 'antd';
import { api, type AdminOp } from '../api';
import { fmtTime, fmtFromNow } from '../util';

const ACTION_LABEL: Record<string, string> = {
  ban: '封禁 / 解封',
  deactivate: '注销账号',
  set_admin: '设 / 取消管理员',
  plugin_order: '插件排序',
  plugin_toggle: '插件启停',
  plugin_settings: '插件设置',
  asset_upload: '上传素材',
  asset_update: '更新素材',
  asset_delete: '删除素材',
  asset_order: '素材排序',
  asset_import: '导入素材包',
  asset_export: '导出素材包',
  site_settings: '站点设置',
};

export function OpsLogPage() {
  const [ops, setOps] = useState<AdminOp[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ ops: AdminOp[] }>('/api/admin/ops')
      .then(d => setOps(d.ops ?? []))
      .catch(e => setError(e.message));
  }, []);

  if (error) return <Alert type="error" showIcon message={error} />;
  return (
    <Table<AdminOp>
      size="small"
      rowKey="id"
      pagination={{ pageSize: 30, showSizeChanger: false }}
      dataSource={ops}
      columns={[
        {
          title: '时间',
          dataIndex: 'created_at',
          width: 170,
          render: (v: number) => <Tooltip title={fmtTime(v)}>{fmtFromNow(v)}</Tooltip>,
        },
        { title: '管理员', dataIndex: 'admin_name', width: 130 },
        { title: '操作', dataIndex: 'action', width: 120, render: (v: string) => ACTION_LABEL[v] ?? v },
        { title: '对象', dataIndex: 'target', width: 160, render: (v?: string) => v || '—' },
        { title: '说明', dataIndex: 'detail', render: (v?: string) => <Typography.Text type="secondary">{v || '—'}</Typography.Text> },
        {
          title: '结果',
          dataIndex: 'ok',
          width: 80,
          render: (v: boolean) => (v ? <Tag color="success">成功</Tag> : <Tag color="error">失败</Tag>),
        },
      ]}
    />
  );
}
