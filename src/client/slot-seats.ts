/**
 * The two host-owned slot seats this plugin registers into, declared locally and for types only.
 *
 * `@deepseek-ai/dsh-client-ui-conversation` and `@deepseek-ai/dsh-client-ui-sidebar-right` own these seats. Neither is a
 * dependency of this package, and neither may become one: the browser half is handed the slots service by the host, so
 * the package needs the names' types and nothing else. This file therefore imports only types, declares only the fields
 * a registrant is required to supply, and emits no code (`export {}`). The build confirms it: no runtime reference to
 * either package appears in `lib/client.js`, and `package.json` is unchanged.
 *
 * These are deliberately NOT verbatim copies of the owners' declarations. The real `sidebar.right.pane.tab` also carries
 * `hookContext` and `inject`; those belong to the pane dispatching the tab body and are not a registrant's business, so
 * they are left out here rather than guessed at. That is safe only while the owners' packages stay out of this package's
 * type graph — a deployment that installs them would merge two different declarations of the same key, which TypeScript
 * rejects. Should that ever be wanted, the owners' packages must arrive as devDependencies and this file must be deleted
 * in the same change, never kept alongside.
 *
 * Kinds and scopes are read from the owners' contracts: the conversation header's `corner` is a session-scoped single
 * seat, and the right pane's `tab` is a keyed seat the host dispatches per registered tab.
 * @module dsh-superagent/src/client/slot-seats
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * The session-scoped corner remains mounted when the host hides blank-Session title chrome. The actions and utilities
     * seats do not, so a pristine Router successor needs this seat to retain its refresh control.
     */
    'conversation.session.header.actions': {
      kind: 'list'
      scope: 'session'
      owner: { children?: never }
    }
    /**
     * One tab in the right pane. Keyed, so several plugins can each own a tab without knowing about the others.
     *
     * Session-scoped: the pane is a column of its own, which is what lets the task rail list work without narrowing a
     * conversation title or a worker name. The owner's declaration additionally carries `hookContext` and `inject`,
     * which the pane supplies when it dispatches a tab body; a registrant supplies neither, so neither is declared here.
     */
    'sidebar.right.pane.tab': {
      kind: 'keyed'
      scope: 'session'
      owner: Record<never, never>
    }
  }
}

export {}