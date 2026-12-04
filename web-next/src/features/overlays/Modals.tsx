/** 所有弹层集中挂在这里，按 store 里的 modal 状态决定显示哪一个。 */
import { NewConvModal } from './NewConvModal';
import { CreateRoomModal } from './CreateRoomModal';
import { MembersDrawer } from './MembersDrawer';
import { BotEditModal } from './BotEditModal';
import { SearchModal } from './SearchModal';
import { ConfirmHost, RenameModal, SettingsModal } from './SmallModals';

export function Modals() {
  return (
    <>
      <NewConvModal />
      <CreateRoomModal />
      <MembersDrawer />
      <BotEditModal />
      <SearchModal />
      <RenameModal />
      <SettingsModal />
      <ConfirmHost />
    </>
  );
}
