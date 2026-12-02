/**
 * The board's own `t()`: one table, one hook, one namespace.
 *
 * Deliberately separate from `dshSuperagent`'s 91 KB registry in `src/client/locales.ts` — merging 37 keys into
 * that table would mean two owners for one file, and this port must not touch it. A `LocaleProvider` above the
 * board supplies the language; without one the hook answers in Chinese, the key-set source of truth, so a
 * component rendered in a test never needs a provider to say something true.
 */
import * as React from 'react'
import { en, fillParams, zh, type WordKey, type WordTable } from './keys.ts'

/** The one call shape a component uses: a key, and the values its placeholders take. */
export type Translate = (key: WordKey, params?: Readonly<Record<string, string | number>>) => string
export type Language = 'zh' | 'en'

/** The two tables, by language. */
export const TABLES: Readonly<Record<Language, WordTable>> = { zh, en }

/** What a component reads when no provider is above it. */
export const defaultTranslate: Translate = (key, params) =>
  fillParams((zh as Readonly<Record<string, string>>)[key] ?? String(key), params)

const Context = React.createContext<Translate>(defaultTranslate)

/** Supplies one language to every board component below it. */
export function LocaleProvider({ language, children }: {
  readonly language: Language
  readonly children: React.ReactNode
}): React.ReactElement {
  const translate = React.useMemo<Translate>(() => {
    const table = TABLES[language] as Readonly<Record<string, string>>
    return (key, params) => fillParams(table[key] ?? (zh as Readonly<Record<string, string>>)[key] ?? String(key), params)
  }, [language])
  return <Context.Provider value={translate}>{children}</Context.Provider>
}

/** The board's translate function. */
export function useT(): Translate {
  return React.useContext(Context)
}
