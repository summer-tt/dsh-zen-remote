import { type KeyboardEvent, type RefObject } from 'react';
import type { NewConversationPanelActions, NewConversationView } from './NewConversationPanel.tsx';
import type { DraftSkillCandidate } from '../../client-data/draft-skills.ts';
import type { DraftEditorHandle } from './register.ts';
export declare function useDraftCompletion(view: NewConversationView, actions: NewConversationPanelActions, editor: RefObject<DraftEditorHandle | null>, disabled: boolean, legacy: boolean, skillRows: readonly DraftSkillCandidate[] | null | undefined, pickImages?: () => void): {
    readCaret: () => void;
    toggleCommandMenu: () => void;
    commandMenuOpen: boolean;
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => boolean;
    onBlur: () => void;
    onCompositionStart: () => void;
    onCompositionEnd: () => void;
    listId: string | undefined;
    activeId: string | undefined;
    menu: import("react").JSX.Element | null;
};
//# sourceMappingURL=DraftCompletionMenu.d.ts.map