/**
 * 模型供应商（只有管理员）：从「个人设置」点进来的一扇抽屉。列表、添加、编辑用同一扇抽屉切换，
 * 不在一扇抽屉里再叠一扇。密钥只出现在添加 / 编辑的表单里：关掉、返回列表就没了（不进状态，不进本机存储），
 * 从服务端拿回来的只有末四位。接口地址和密钥不出服务端——管理员的管理接口除外。
 */

import { useEffect, useState } from 'react';
import { App as AntApp, Button, Checkbox, Collapse, Drawer, Grid, Input, InputNumber, Popconfirm, Radio, Switch, Tag, Tooltip } from 'antd';
import { ApiOutlined, CloseOutlined, DeleteOutlined, EditOutlined } from '@ant-design/icons';
import { errMsg } from '../../api/http';
import { app } from '../../store/app';
import { modelLabel } from '../../store/real/format';
import {
  deleteProvider, extraBodyOf, fetchProviderModels, refreshProviders, saveProvider, setDefaultModel, testProvider,
  type ProbeFail, type ProbeOK,
} from '../../store/real/providers';
import type { Provider } from '../../store/types';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 拉回来的模型不超过这么多就全选上：只返回一两个模型的网关，拉完直接保存就能用。再多就让人自己勾。 */
const FETCH_SELECT_ALL_LIMIT = 30;

/** 站点默认模型现在叫什么（显示名）；没有默认模型时是空。 */
function defaultLabel() {
  const s = app.get();
  if (s.providerDefault) {
    const p = s.providers.find(x => x.id === s.providerDefault?.providerId);
    const m = p?.models.find(x => x.id === s.providerDefault?.model);
    if (p && m) return `${p.name} / ${modelLabel(m)}`;
  }
  return s.builtinModel ?? '';
}

/** 删除前的确认里写明有几个机器人在用、删除后它们会变成什么（之后没有模型可用的，写明它们将不再回复）。 */
function deleteText(p: Provider) {
  const s = app.get();
  const n = p.botsUsing ?? 0;
  if (s.providerDefault?.providerId === p.id) {
    if (s.builtinModel) return `有 ${n} 个机器人在用它。删除后站点默认模型退回内置来源「${s.builtinModel}」。确定删除？`;
    return n > 0
      ? `有 ${n} 个机器人在用它，它又是站点默认模型的来源。删除以后这些机器人将不再回复，直到你另外设一个默认模型。确定删除？`
      : '它现在是站点默认模型的来源，删除以后站点就没有默认模型了。确定删除？';
  }
  if (n === 0) return '确定删除这个供应商？接口地址和密钥一起删掉。';
  // 站点没有默认模型时，「改用站点默认」就是没有模型可用：照实说
  const name = defaultLabel();
  return name
    ? `有 ${n} 个机器人在用它。删除后它们改用站点默认模型（${name}）。确定删除？`
    : `有 ${n} 个机器人在用它，站点现在又没有默认模型。删除以后这些机器人将不再回复，直到你设一个默认模型。确定删除？`;
}

function elapsed(ms?: number) {
  return ms === undefined ? '' : `，${ms} 毫秒`;
}

// ---------- 列表 ----------

function ProviderCard({ p, onEdit }: { p: Provider; onEdit: (id: string) => void }) {
  const { message } = AntApp.useApp();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState('');
  const [removing, setRemoving] = useState(false);

  const runTest = async () => {
    if (testing) return;
    setTesting(true);
    setResult('');
    try {
      const r = await testProvider({ baseUrl: p.baseUrl ?? '', id: p.id });
      setResult(r.ok ? `连接成功：${r.modelCount} 个模型${elapsed(r.elapsedMs)}` : `没连上：${r.error}${elapsed(r.elapsedMs)}`);
    } catch (e) {
      setResult(`没连上：${errMsg(e)}`);
    } finally {
      setTesting(false);
    }
  };

  const runDelete = async () => {
    setRemoving(true);
    try {
      const r = await deleteProvider(p.id);
      // 有机器人因此没有模型可用最要紧，先说它；其次才是「改用了站点默认」
      if (r.defaultless > 0) message.warning(`已删除。${r.defaultless} 个机器人现在没有模型可用，直到你另设一个默认模型`);
      else if (r.moved > 0) message.success(`已删除。${r.moved} 个机器人改用了站点默认模型`);
      else message.success('已删除');
    } catch (e) {
      message.error(errMsg(e));
    } finally {
      setRemoving(false);
    }
  };

  const setDefault = async (model: string) => {
    try {
      await setDefaultModel(p.id, model);
      message.success('已设为站点默认模型');
    } catch (e) {
      message.error(errMsg(e));
    }
  };

  return (
    <article className="cx-prov-card" data-shot={'provider-' + p.id}>
      <div className="cx-prov-card-head">
        <span className="cx-prov-card-name cngp-ellipsis">{p.name}</span>
        <Tag variant="filled" className={cls('cx-mini-tag', !p.shared && 'is-muted')}>{p.shared ? '共享' : '仅管理员'}</Tag>
        <span className="cx-prov-card-actions">
          <Button type="text" size="small" icon={<ApiOutlined />} data-shot="provider-test" loading={testing} onClick={() => void runTest()}>测试连接</Button>
          <Button type="text" size="small" icon={<EditOutlined />} data-shot="provider-edit" onClick={() => onEdit(p.id)}>编辑</Button>
          <Popconfirm
            title="删除这个供应商？"
            description={deleteText(p)}
            okText="删除"
            okButtonProps={{ danger: true, loading: removing }}
            cancelText="取消"
            placement="topRight"
            onConfirm={() => void runDelete()}
          >
            <Button type="text" size="small" danger icon={<DeleteOutlined />} data-shot="provider-delete">删除</Button>
          </Popconfirm>
        </span>
      </div>
      <div className="cx-prov-card-facts">
        <span className="cx-prov-url cngp-ellipsis" title={p.baseUrl}>{p.baseUrl}</span>
        <span className="cx-prov-key" data-shot="provider-key-hint">密钥 {p.hasKey ? p.keyHint || '••••' : '没有'}</span>
        <span data-shot="provider-bots-using">{p.botsUsing ? `${p.botsUsing} 个机器人在用` : '没有机器人在用'}</span>
      </div>
      <div className="cx-prov-models-list">
        {p.models.length ? (
          p.models.map(m => (
            <div className={cls('cx-prov-model', m.isDefault && 'is-default')} key={m.id} data-shot={'provider-model-' + m.id}>
              <span className="cx-prov-model-name cngp-ellipsis">{modelLabel(m)}</span>
              {m.alias ? <span className="cx-prov-model-id cngp-ellipsis" title={m.id}>{m.id}</span> : null}
              {m.isDefault ? (
                <Tag variant="filled" className="cx-mini-tag">默认</Tag>
              ) : (
                <Button type="text" size="small" className="cx-prov-set-default" data-shot={'provider-set-default-' + m.id} onClick={() => void setDefault(m.id)}>设为默认</Button>
              )}
            </div>
          ))
        ) : (
          <span className="cx-prov-models-empty">还没有模型</span>
        )}
      </div>
      {result ? <div className="cx-prov-probe" data-shot="provider-test-result">{result}</div> : null}
    </article>
  );
}

function ProvidersList({ onAdd, onEdit }: { onAdd: () => void; onEdit: (id: string) => void }) {
  const providers = app.use(s => s.providers);
  const hasDefault = app.use(s => s.hasDefaultModel);
  const { message } = AntApp.useApp();

  const name = defaultLabel();
  return (
    <div className="cx-providers" data-shot="providers-list">
      <div className="cx-prov-summary" data-shot="provider-default">
        <span className="cx-prov-summary-label">站点默认模型</span>
        <span className="cx-prov-summary-value">
          {hasDefault ? name || '站点默认' : '还没有设置'}
          {hasDefault && !app.get().providerDefault ? <span className="cx-prov-summary-note">（内置来源）</span> : null}
        </span>
        <span className="cx-setting-desc">
          {hasDefault
            ? '没带模型的机器人用它。在每个供应商的模型上点「设为默认」可以换。'
            : '还没有默认模型：建机器人时要自己选模型。头一个带着模型的供应商保存以后，它的第一个模型会成为默认。'}
        </span>
      </div>
      {providers.length ? (
        <div className="cx-prov-cards">
          {providers.map(p => <ProviderCard key={p.id} p={p} onEdit={onEdit} />)}
        </div>
      ) : (
        <div className="cx-prov-empty" data-shot="providers-empty">
          还没有添加供应商。
          <br />
          添加一个 OpenAI 兼容的接口（地址和密钥），再从它那里拉一份模型名单，机器人就有模型可用了。
        </div>
      )}
      {app.get().builtinModel ? (
        <div className="cx-prov-builtin" data-shot="provider-builtin">
          <span className="cx-prov-builtin-name">内置来源 · {app.get().builtinModel}</span>
          <span className="cx-setting-desc">来自服务器上的 llm.json，只读；管理员没有另设默认时它就是默认。</span>
          {app.get().providerDefault ? (
            <Button
              size="small"
              data-shot="provider-use-builtin"
              onClick={() => {
                setDefaultModel('', null)
                  .then(() => message.success('站点默认模型改回内置来源'))
                  .catch(e => message.error(errMsg(e)));
              }}
            >
              取消默认，改用它
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="cx-prov-foot">
        <Button type="primary" icon={<span className="cx-prov-plus">＋</span>} data-shot="provider-add" onClick={onAdd}>添加供应商</Button>
      </div>
    </div>
  );
}

// ---------- 添加 / 编辑 ----------

/** 模型表里的一行。origin 说它从哪来：已存着的、刚拉回来的、手动添的（只有手动的和拉回来的会跟着下一次拉取换掉）。 */
interface Row {
  key: string;
  on: boolean;
  id: string;
  alias: string;
  origin: 'saved' | 'fetched' | 'manual';
}

let rowSeq = 0;

function ProviderForm({ id, onBack }: { id?: string; onBack: () => void }) {
  const { message } = AntApp.useApp();
  const provider = app.use(s => (id ? s.providers.find(p => p.id === id) : undefined));
  const loadedId = provider?.id;
  const editing = !!id;

  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [defaultPick, setDefaultPick] = useState<string | null>(null);
  const [shared, setShared] = useState(true);
  const [advanced, setAdvanced] = useState(false);
  const [concurrency, setConcurrency] = useState<number | null>(1);
  const [timeout, setTimeoutSec] = useState<number | null>(120);
  const [extra, setExtra] = useState('');
  const [note, setNote] = useState('');
  const [probe, setProbe] = useState<ProbeOK | ProbeFail | null>(null);
  const [errors, setErrors] = useState<{ form?: string; name?: string; url?: string; key?: string; extra?: string; models?: string }>({});
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [testing, setTesting] = useState(false);

  // 每次打开（或者换了一个供应商）都从它的现状读起。名册还没取到的时候先等着，取到再填
  useEffect(() => {
    if (editing && !loadedId) return;
    const extraBody = provider?.options?.extraBody;
    setName(provider?.name ?? '');
    setBaseUrl(provider?.baseUrl ?? '');
    setApiKey(''); // 密钥只写不读：这里永远是空的
    setRows((provider?.models ?? []).map(m => ({ key: m.id, on: true, id: m.id, alias: m.alias, origin: 'saved' })));
    setDefaultPick(provider?.models.find(m => m.isDefault)?.id ?? null);
    setShared(provider?.shared ?? true);
    setConcurrency(provider?.options?.concurrency ?? 1);
    setTimeoutSec(provider?.options?.timeoutSec ?? 120);
    setExtra(extraBody && Object.keys(extraBody).length ? JSON.stringify(extraBody, null, 2) : '');
    const opt = provider?.options;
    setAdvanced(!!opt && (opt.concurrency !== 1 || opt.timeoutSec !== 120 || Object.keys(opt.extraBody ?? {}).length > 0));
    setNote('');
    setProbe(null);
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, loadedId]);

  const setRow = (key: string, patch: Partial<Row>) => setRows(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r)));
  const addRow = () => {
    const key = 'new-' + ++rowSeq;
    setRows(rs => [...rs, { key, on: true, id: '', alias: '', origin: 'manual' }]);
  };
  const trimUrl = () => baseUrl.trim().replace(/\/+$/, '');

  const doFetch = async () => {
    if (fetching || testing) return;
    if (!/^https?:\/\//i.test(baseUrl.trim())) {
      setErrors(e => ({ ...e, url: '先填接口地址（以 http:// 或 https:// 开头）' }));
      return;
    }
    setErrors(e => ({ ...e, url: undefined }));
    setFetching(true);
    setNote('');
    try {
      const d = await fetchProviderModels({ baseUrl, apiKey: apiKey || undefined, id });
      if (!d.ok) {
        setNote(`没拉到：${d.error}`);
        return;
      }
      const all = d.models.length <= FETCH_SELECT_ALL_LIMIT;
      setRows(rs => {
        const kept = rs.filter(r => r.origin !== 'fetched');
        const known = new Set(kept.map(r => r.id.trim()));
        const fresh: Row[] = d.models.filter(m => !known.has(m)).map(m => ({ key: 'f-' + m, on: all, id: m, alias: '', origin: 'fetched' }));
        return [...kept, ...fresh];
      });
      setNote(d.models.length ? `拉回来 ${d.models.length} 个模型${all ? '，都已勾上' : '，勾上要用的'}` : '对方没有返回任何模型：可以手动添加');
    } catch (e) {
      setNote(`没拉到：${errMsg(e)}`);
    } finally {
      setFetching(false);
    }
  };

  const doTest = async () => {
    if (fetching || testing) return;
    if (!/^https?:\/\//i.test(baseUrl.trim())) {
      setErrors(e => ({ ...e, url: '先填接口地址（以 http:// 或 https:// 开头）' }));
      return;
    }
    setTesting(true);
    setProbe(null);
    try {
      setProbe(await testProvider({ baseUrl, apiKey: apiKey || undefined, id }));
    } catch (e) {
      setProbe({ ok: false, error: errMsg(e) });
    } finally {
      setTesting(false);
    }
  };

  const submit = async () => {
    if (busy || fetching || testing) return;
    const errs: typeof errors = {};
    const trimmedName = name.trim();
    const url = trimUrl();
    if (!trimmedName) errs.name = '请给供应商起个名字';
    if (!/^https?:\/\//i.test(url)) errs.url = '接口地址需以 http:// 或 https:// 开头';
    // 改了接口地址就要重新填密钥：不让存着的密钥被发到别的地址去（后端也会拒，这里先说一声）
    if (editing && provider?.hasKey && !apiKey.trim() && provider.baseUrl !== url) errs.key = '改了接口地址，要重新填 API 密钥';
    const enabled = rows.filter(r => r.on && r.id.trim());
    if (enabled.map(r => r.id.trim()).some((x, i, a) => a.indexOf(x) !== i)) errs.models = '模型名不能重复';
    let extraObj: Record<string, unknown> | null = null;
    try {
      extraObj = extraBodyOf(extra);
    } catch (e) {
      errs.extra = errMsg(e, '额外请求参数不对');
    }
    if (Object.keys(errs).length) {
      setErrors(errs);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const res = await saveProvider(
        {
          name: trimmedName, baseUrl: url, apiKey: apiKey.trim() || undefined, shared,
          models: enabled.map(r => ({ id: r.id, alias: r.alias })),
          options: { concurrency: concurrency ?? 1, timeoutSec: timeout ?? 120, extraBody: extraObj ? JSON.stringify(extraObj) : '' },
        },
        id,
      );
      // 模型表里圈的那个默认：存下来以后再设（新建的得先有 id）。没圈就不动站点原来的默认
      const pick = defaultPick && enabled.some(r => r.id.trim() === defaultPick) ? defaultPick : null;
      const now = app.get().providerDefault;
      if (pick && !(now?.providerId === res.id && now.model === pick)) await setDefaultModel(res.id, pick);
      if (res.autoDefault) message.success('已保存。站点原来没有默认模型，它的第一个模型已经成为站点默认');
      else if (pick) message.success('已保存，站点默认模型也更新了');
      else message.success('已保存');
      setApiKey('');
      onBack();
    } catch (e) {
      setErrors(errs2 => ({ ...errs2, form: errMsg(e) }));
    } finally {
      setBusy(false);
    }
  };

  if (editing && !loadedId) return <div className="cx-prov-empty">读取中…</div>;

  const enabledCount = rows.filter(r => r.on && r.id.trim()).length;
  const willAutoDefault = !app.get().hasDefaultModel && enabledCount > 0;

  return (
    <div className="cx-prov-form" data-shot="provider-form">
      <div className="cx-field">
        <span className="cx-field-label">名称</span>
        <Input data-shot="provider-name" maxLength={60} value={name} onChange={e => setName(e.target.value)} placeholder="给它起个名字，比如：某家的接口" status={errors.name ? 'error' : undefined} autoFocus />
        {errors.name ? <div className="cx-field-error">{errors.name}</div> : null}
      </div>

      <div className="cx-field">
        <span className="cx-field-label">接口地址</span>
        <Input data-shot="provider-url" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://…/v1" status={errors.url ? 'error' : undefined} />
        <div className="cx-field-desc">OpenAI 兼容的接口，一般以 /v1 结尾。</div>
        {errors.url ? <div className="cx-field-error">{errors.url}</div> : null}
      </div>

      <div className="cx-field">
        <span className="cx-field-label">API 密钥<em>对方要密钥才填</em></span>
        <div className="cx-prov-key-row">
          <Input.Password
            data-shot="provider-key"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            autoComplete="new-password"
            placeholder={editing && provider?.hasKey ? `已保存 ${provider.keyHint || '••••'}，留空表示不修改` : 'sk-…'}
            status={errors.key ? 'error' : undefined}
          />
          <Button data-shot="provider-test-btn" loading={testing} onClick={() => void doTest()}>测试连接</Button>
        </div>
        <div className="cx-field-desc">密钥只往服务端送，存下以后界面上只看得到末四位。</div>
        {errors.key ? <div className="cx-field-error">{errors.key}</div> : null}
        {probe ? (
          <div className={cls('cx-prov-probe', probe.ok ? 'is-ok' : 'is-bad')} data-shot="provider-test-result">
            {probe.ok ? `连接成功：${probe.modelCount} 个模型${elapsed(probe.elapsedMs)}` : `没连上：${probe.error}${elapsed(probe.elapsedMs)}`}
          </div>
        ) : null}
      </div>

      <div className="cx-field">
        <span className="cx-field-label">模型</span>
        <div className="cx-prov-models" data-shot="provider-models">
          <div className="cx-prov-models-bar">
            <Button size="small" data-shot="provider-model-add" onClick={addRow} disabled={fetching}>手动添加</Button>
            <Button size="small" type="primary" data-shot="provider-fetch" loading={fetching} onClick={() => void doFetch()}>获取模型</Button>
          </div>
          {rows.length ? (
            <>
              <div className="cx-prov-model-grid is-head"><span>启用</span><span>模型名</span><span>显示名</span><span>默认</span></div>
              {rows.map(r => (
                <div className={cls('cx-prov-model-grid', !r.on && 'is-off')} data-shot="provider-model-row" key={r.key}>
                  <span><Checkbox data-shot="provider-model-on" checked={r.on} onChange={e => setRow(r.key, { on: e.target.checked })} /></span>
                  <span className="cx-prov-model-id">
                    {r.origin === 'manual' ? (
                      <Input data-shot="provider-model-name" size="small" value={r.id} placeholder="模型名" onChange={e => setRow(r.key, { id: e.target.value })} />
                    ) : (
                      <span className="cngp-ellipsis" title={r.id}>{r.id}</span>
                    )}
                  </span>
                  <span><Input data-shot="provider-model-alias" size="small" value={r.alias} maxLength={60} placeholder="选填" onChange={e => setRow(r.key, { alias: e.target.value })} /></span>
                  <span>
                    {r.on && r.id.trim() ? (
                      <Radio data-shot="provider-model-default" checked={defaultPick === r.id.trim()} onChange={() => setDefaultPick(r.id.trim())} />
                    ) : null}
                  </span>
                </div>
              ))}
            </>
          ) : (
            <div className="cx-prov-models-empty">还没有模型。点「获取模型」从接口拉一份名单，或者手动添加。</div>
          )}
          {note ? <div className="cx-prov-probe" data-shot="provider-fetch-result">{note}</div> : null}
          {errors.models ? <div className="cx-field-error">{errors.models}</div> : null}
          <div className="cx-field-desc">
            显示名：别人看得到机器人用的是哪个模型；不填就显示模型名。
            {willAutoDefault && !defaultPick ? ' 站点还没有默认模型：保存后，勾上的第一个模型会成为站点默认。' : ''}
          </div>
        </div>
      </div>

      <Collapse
        ghost
        size="small"
        className="cx-prov-advanced"
        data-shot="provider-advanced"
        activeKey={advanced ? ['a'] : []}
        onChange={keys => setAdvanced(keys.length > 0)}
        items={[{
          key: 'a',
          label: '高级',
          children: (
            <div className="cx-prov-advanced-body">
              <div className="cx-prov-advanced-row">
                <span className="cx-setting-main">
                  <span className="cx-setting-name">同时生成数</span>
                  <span className="cx-setting-desc">这个供应商最多同时跑几个请求；别的供应商不受它影响</span>
                </span>
                <InputNumber data-shot="provider-concurrency" min={1} max={32} value={concurrency} onChange={v => setConcurrency(v)} />
              </div>
              <div className="cx-prov-advanced-row">
                <span className="cx-setting-main">
                  <span className="cx-setting-name">超时（秒）</span>
                  <span className="cx-setting-desc">一次生成最多等多久</span>
                </span>
                <InputNumber data-shot="provider-timeout" min={5} max={600} value={timeout} onChange={v => setTimeoutSec(v)} />
              </div>
              <div className="cx-field">
                <span className="cx-field-label">额外请求参数<em>JSON，可空</em></span>
                <Input.TextArea data-shot="provider-extra" rows={3} value={extra} placeholder='{"temperature": 0.7}' onChange={e => setExtra(e.target.value)} style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }} />
                {errors.extra ? <div className="cx-field-error">{errors.extra}</div> : null}
              </div>
            </div>
          ),
        }]}
      />

      <div className="cx-prov-share" data-shot="provider-shared">
        <span className="cx-setting-main">
          <span className="cx-setting-name">共享给所有人</span>
          <span className="cx-setting-desc">别人建机器人时也能选它的模型。取消只影响以后能不能选，已经在用的照常。</span>
        </span>
        <Switch checked={shared} onChange={setShared} />
      </div>

      {errors.form ? <div className="cx-field-error cx-prov-form-error" data-shot="provider-form-error">{errors.form}</div> : null}

      <div className="cx-prov-foot">
        <Button onClick={onBack} data-shot="provider-back">返回</Button>
        <span className="cx-prov-foot-spacer" />
        <Button type="primary" data-shot="provider-save" loading={busy} disabled={fetching || testing} onClick={() => void submit()}>保存</Button>
      </div>
    </div>
  );
}

// ---------- 抽屉 ----------

export function ProvidersDrawer() {
  const screens = Grid.useBreakpoint();
  const isMobile = Object.keys(screens).length > 0 && !screens.md;
  const open = app.use(s => s.modal?.kind === 'providers');
  const edit = app.use(s => (s.modal?.kind === 'providers' ? s.modal.edit ?? '' : ''));
  useEffect(() => {
    if (open) void refreshProviders();
  }, [open, edit]);

  const title = !edit ? '模型供应商' : edit === 'new' ? '添加供应商' : '编辑供应商';
  const sub = !edit
    ? '机器人用的模型从这里来。接口地址和密钥只留在服务端。'
    : edit === 'new'
      ? '填名称、接口地址和密钥，点「获取模型」勾上要用的，保存。'
      : '密钥留空表示不修改。';

  return (
    <Drawer
      open={open}
      onClose={() => app.set({ modal: null })}
      closable={false}
      placement="right"
      size={isMobile ? '100%' : 600}
      mask={{ blur: true }}
      rootClassName="cx-prov-drawer"
      classNames={{ header: 'cx-drawer-head', body: 'cx-drawer-body' }}
      extra={
        // 关闭按钮放在标题栏最右边（和插件面板的壳子一致）
        <Tooltip title="关闭">
          <Button type="text" size="small" shape="circle" icon={<CloseOutlined />} aria-label="关闭模型供应商" onClick={() => app.set({ modal: null })} />
        </Tooltip>
      }
      title={
        <span className="cx-drawer-title">
          <span className="cx-prov-title-main">{title}</span>
          <span className="cx-prov-title-sub">{sub}</span>
        </span>
      }
    >
      {!edit ? (
        <ProvidersList onAdd={() => app.set({ modal: { kind: 'providers', edit: 'new' } })} onEdit={id => app.set({ modal: { kind: 'providers', edit: id } })} />
      ) : (
        <ProviderForm
          key={edit}
          id={edit === 'new' ? undefined : edit}
          onBack={() => app.set({ modal: { kind: 'providers' } })}
        />
      )}
    </Drawer>
  );
}
