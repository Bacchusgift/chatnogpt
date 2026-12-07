import { app, type AppState } from '../../store/app';

/** 某一种弹层现在是否打开。 */
export function useModal(kind: NonNullable<AppState['modal']>['kind']) {
  return app.use(s => s.modal?.kind === kind);
}

/** 弹窗标题：主标题下面跟一行小字说明。 */
export function ModalTitle({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="cx-modal-title">
      <div className="cx-modal-title-main">{title}</div>
      {sub ? <div className="cx-modal-title-sub">{sub}</div> : null}
    </div>
  );
}
