/** 所有弹层集中挂在这里，按 store 里的 modal 状态决定显示哪一个。 */
import { NewConvModal } from './NewConvModal';
import { CreateRoomModal } from './CreateRoomModal';
import { MembersDrawer } from './MembersDrawer';
import { NewBotModal } from './NewBotModal';
import { SearchModal } from './SearchModal';
import { ConfirmHost, RenameModal, SettingsModal } from './SmallModals';
import { ProvidersDrawer } from '../settings/ProvidersDrawer';

export function Modals() {
  return (
    <>
      <NewConvModal />
      <CreateRoomModal />
      <MembersDrawer />
      <NewBotModal />
      <SearchModal />
      <RenameModal />
      <SettingsModal />
      <ProvidersDrawer />
      <ConfirmHost />
    </>
  );
}
