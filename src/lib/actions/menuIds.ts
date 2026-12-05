/** The menus a command is listed in: `general` is the ⌘K palette's own line, the rest are the main
 *  menu's and the macOS menu bar's, in their order. */
export const MENU_IDS = ['general', 'file', 'edit', 'view', 'object', 'text', 'arrange', 'help'] as const

export type MenuId = (typeof MENU_IDS)[number]
