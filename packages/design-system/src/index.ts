// @nova/design-system -- the approved components. Screens are assembled only
// from these; a screen that needs something else adds it here first, with
// screenshots, through review.
export { ActivityList, focusActivity } from "./components/ActivityList.tsx";
export type { ActivityListProps, ActivityRowData } from "./components/ActivityList.tsx";
export { AppShell } from "./components/AppShell.tsx";
export type { AppShellProps, Destination } from "./components/AppShell.tsx";
export { fitPhone } from "./phone.ts";
export { BackLink } from "./components/BackLink.tsx";
export type { BackLinkProps } from "./components/BackLink.tsx";
export { Button } from "./components/Button.tsx";
export type { ButtonProps, ButtonVariant } from "./components/Button.tsx";
export { Composer } from "./components/Composer.tsx";
export { afterAccepted, clearDrafts, clearNotSent, discardDraft, keptDraft, settleSend, trySend, unsentDrafts } from "./components/Composer.tsx";
export { ConfirmBar } from "./components/ConfirmBar.tsx";
export type { ConfirmBarProps } from "./components/ConfirmBar.tsx";
export { Choices } from "./components/Choices.tsx";
export type { ChoiceOption, ChoicesProps } from "./components/Choices.tsx";
export type { ComposerProps, SendHandler, SendOutcome, SendResult } from "./components/Composer.tsx";
export { Facts } from "./components/Facts.tsx";
export type { Fact } from "./components/Facts.tsx";
export { Field, Form } from "./components/Form.tsx";
export type { FieldProps, FormProps } from "./components/Form.tsx";
export { Header } from "./components/Header.tsx";
export type { HeaderProps } from "./components/Header.tsx";
export { isAtBottom, Message, MessageList } from "./components/Message.tsx";
export type { MessageProps } from "./components/Message.tsx";
export { Orb } from "./components/Orb.tsx";
export type { OrbProps, OrbState } from "./components/Orb.tsx";
export { Actions, Page, Prose, Section } from "./components/Section.tsx";
export { recentSessions, SessionList, SessionRow } from "./components/SessionList.tsx";
export type { SessionGroupData, SessionListProps, SessionRowData, SessionRowProps } from "./components/SessionList.tsx";
export { Notice, StatePanel } from "./components/StatePanel.tsx";
export type { NoticeProps, StatePanelProps } from "./components/StatePanel.tsx";
export { StatusDot, StatusText } from "./components/StatusText.tsx";
export type { Status, StatusTextProps } from "./components/StatusText.tsx";
export { Tile, TileGrid } from "./components/Tile.tsx";
export type { TileProps } from "./components/Tile.tsx";
export * as tokens from "./tokens/index.ts";
