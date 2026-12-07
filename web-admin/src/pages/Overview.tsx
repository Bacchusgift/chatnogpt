/** 概览：账号数、机器人数量、今天的消息数和发过消息的人数、各插件今天的用量、版本和启动时间。 */

import { useEffect, useState } from 'react';
import { Alert, Card, Col, Row, Space, Statistic, Table, Typography } from 'antd';
import { api, type Overview as OverviewData } from '../api';
import { fmtTime, fmtFromNow } from '../util';

export function OverviewPage() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<OverviewData>('/api/admin/overview').then(setData).catch(e => setError(e.message));
  }, []);

  if (error) return <Alert type="error" showIcon message={error} />;
  if (!data) return <Card loading />;
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Row gutter={16}>
        <Col span={6}>
          <Card>
            <Statistic title="账号数" value={data.accounts} suffix="（不含已注销）" />
          </Card>
        </Col>
        <Col span={6}>
          <Card>
            <Statistic title="机器人" value={data.bots} />
          </Card>
        </Col>
        <Col span={6}>
          <Card>
            <Statistic title="今天的消息" value={data.messages_today} />
          </Card>
        </Col>
        <Col span={6}>
          <Card>
            <Statistic title="今天发过消息的人" value={data.active_today} />
          </Card>
        </Col>
      </Row>
      <Card title="各插件今天被玩了几局" size="small">
        <Table
          size="small"
          rowKey="name"
          pagination={false}
          dataSource={data.plugin_plays}
          columns={[
            { title: '插件', dataIndex: 'title' },
            { title: '今天的局数', dataIndex: 'plays', width: 140, align: 'right' as const },
          ]}
        />
      </Card>
      <Typography.Text type="secondary">
        程序版本 v{data.version} · {fmtTime(data.started_at)} 启动（{fmtFromNow(data.started_at)}）
      </Typography.Text>
    </Space>
  );
}
