/**
 * "Add people": a picker over the space's members who are not in the chat
 * yet. Framework-free; the participants panel renders it above the list.
 *
 * Mac reference: `InlineMac/Features/Chat/Participants/AddParticipantsSheet.swift`
 * (search field, the space's members minus the chat's participants, several
 * at once, then Add).
 *
 * Keys, in the search field (focus stays there; the kit listbox is passive and
 * the field points at the active row with `aria-activedescendant`):
 * - Up and Down move through the matches;
 * - Enter with text typed picks the active match (it joins the chips and the
 *   text clears), so several can be picked by typing;
 * - Enter with nothing typed adds the picked people (or the active match when
 *   none is picked yet);
 * - Backspace in an empty field drops the last pick; Escape closes.
 * A click on a row picks or unpicks it.
 */

import { avatarPhoto, type AvatarPhotoProps, userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { MemberRow, RowKey, UserRow } from "@inline/core-protocol"
import type { SpaceID, UserID } from "@inline/ids"
import { batch, computed, effect, plainEqual, signal, untracked, type Dispose, type ReadSignal, type StoreClient, type SubscriptionHandle } from "@inline/reactive"
import { ListboxController, normalizeText } from "@inline/ui"

export type AddCandidate = {
  readonly userId: UserID
  readonly name: string
  readonly username?: string
  readonly avatar: { readonly name: string; readonly seed: string } & AvatarPhotoProps
}

export type AddPeopleOptions = {
  readonly client: StoreClient
  /** The chat's space (its root's); without one there is no one to offer. */
  readonly spaceId: ReadSignal<SpaceID | undefined>
  /** Already in the chat, being added, or the viewer. */
  readonly excluded: ReadSignal<ReadonlySet<UserID>>
  /** Add these people (`MemberActions.add`). */
  readonly onAdd: (userIds: readonly UserID[]) => void
  /**
   * Inside another form (New Thread): Enter with nothing typed is left to the
   * form, and Escape does not close the picker.
   */
  readonly embedded?: boolean
}

export type AddPeopleModel = ReturnType<typeof createAddPeople>

export const createAddPeople = (options: AddPeopleOptions) => {
  const store = options.client.store
  const open = signal(false)
  const query = signal("")
  const picked = signal<readonly UserID[]>([])
  let members: { space: SpaceID; handle: SubscriptionHandle } | undefined
  const membersList = signal<SubscriptionHandle | undefined>(undefined)

  // The space's members, subscribed only while the picker is open.
  const stop: Dispose = effect(() => {
    const space = open.get() ? options.spaceId.get() : undefined
    untracked(() => {
      if (members?.space === space) return
      members?.handle.unsubscribe()
      members = space === undefined ? undefined : { space, handle: options.client.subscribe({ kind: "spaceMembers", spaceId: space }) }
      membersList.set(members?.handle)
    })
  })

  // A chat outside a space (a home thread) has no member list. As in the Mac
  // sheet, the people with a direct chat come first, from the device, and then
  // who the server finds for what is typed.
  const chats = signal<SubscriptionHandle | undefined>(undefined)
  const stopChats: Dispose = effect(() => {
    const active = open.get() && options.spaceId.get() === undefined
    untracked(() => {
      if (active === (chats.peek() !== undefined)) return
      chats.peek()?.unsubscribe()
      chats.set(active ? options.client.subscribe({ kind: "sidebar", mode: "all" }) : undefined)
    })
  })
  const searched = signal<readonly UserRow[]>([])
  /** Everyone the search has shown, so a pick keeps its chip after the next query. */
  const seen = new Map<UserID, UserRow>()
  /** People picked on an earlier page, who may not be on the device. */
  const restored = new Map<UserID, AddCandidate>()
  const searching = signal(false)
  const searchFailed = signal(false)
  let search: { query: string; handle: SubscriptionHandle; stop: Dispose } | undefined
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  const endSearch = () => {
    if (searchTimer !== undefined) clearTimeout(searchTimer)
    searchTimer = undefined
    search?.stop()
    search?.handle.unsubscribe()
    search = undefined
  }
  const stopSearch: Dispose = effect(() => {
    const text = query.get().trim().replace(/^@/, "")
    const active = open.get() && options.spaceId.get() === undefined
    untracked(() => {
      if (!active || text.length < 2) {
        endSearch()
        searching.set(false)
        searchFailed.set(false)
        searched.set([])
        return
      }
      if (search?.query === text) return
      endSearch()
      searchFailed.set(false)
      searching.set(true)
      searchTimer = setTimeout(() => {
        searchTimer = undefined
        const handle = options.client.subscribe({ kind: "searchUsers", request: { query: text, limit: 20 } })
        const stop = effect(() => {
          const value = handle.resource.get()
          if (value?.kind !== "remoteSearch" || value.status === "pending") return
          untracked(() => {
            searching.set(false)
            searchFailed.set(value.status !== "done")
            const users = value.status === "done" && value.result.kind === "users" ? value.result.users : []
            for (const user of users) seen.set(user.id, user)
            searched.set(users)
          })
        })
        search = { query: text, handle, stop }
      }, 250)
    })
  })

  const candidateCache = new Map<UserID, AddCandidate>()
  const candidateOf = (userId: UserID): AddCandidate | undefined => {
    const stored = store.row("user", userId).get()
    // A person found by the server search may not be on the device.
    const user = stored?.kind === "user" ? stored : seen.get(userId)
    if (user?.kind !== "user") return restored.get(userId)
    const name = userDisplayName(user)
    const username = user.username?.trim().replace(/^@+/, "") || undefined
    const previous = candidateCache.get(userId)
    if (
      previous &&
      previous.name === name &&
      previous.username === username &&
      previous.avatar.src === user.photoUrl &&
      previous.avatar.transparent === user.photoTransparent
    ) {
      return previous
    }
    const next: AddCandidate = {
      userId,
      name,
      ...(username ? { username } : {}),
      avatar: { name, seed: userAvatarSeed(user), ...avatarPhoto(user) },
    }
    candidateCache.set(userId, next)
    return next
  }

  /** Who can be added: the space's members in its order, or the people known here and then those found. */
  const everyone = computed<readonly AddCandidate[]>(
    () => {
      const handle = membersList.get()
      if (!handle) {
        const excluded = options.excluded.get()
        const known = (chats.get()?.list.get() ?? []).flatMap((key) => {
          const row = store.rowByKey(key as RowKey).get()
          return row?.kind === "dialog" && row.peerUserId !== undefined ? [row.peerUserId] : []
        })
        return [...new Set([...known, ...searched.get().map((user) => user.id)])]
          .filter((id) => !excluded.has(id))
          .flatMap((id) => candidateOf(id) ?? [])
      }
      const excluded = options.excluded.get()
      const out: AddCandidate[] = []
      for (const key of handle.list.get()) {
        const row = store.rowByKey(key as RowKey).get() as MemberRow | undefined
        if (row?.kind !== "member" || excluded.has(row.userId)) continue
        const candidate = candidateOf(row.userId)
        if (candidate) out.push(candidate)
      }
      return out
    },
    { equals: plainEqual },
  )

  const matches = computed<readonly AddCandidate[]>(
    () => {
      const text = normalizeText(query.get().trim().replace(/^@/, ""))
      const all = everyone.get()
      return text === "" ? all : all.filter((c) => normalizeText(c.name).includes(text) || (c.username !== undefined && normalizeText(c.username).startsWith(text)))
    },
    { equals: plainEqual },
  )

  const loading = computed(() => {
    const handle = membersList.get()
    if (!handle) return searching.get() && matches.get().length === 0
    const value = handle.resource.get()
    return value === undefined || (value.kind === "roster" && value.loading && everyone.get().length === 0)
  })

  /** Under the list: why there is nobody, or that there may be more. */
  const statusText = computed(() => {
    if (matches.get().length > 0) return searchFailed.get() ? "Couldn't look for more people." : undefined
    if (loading.get()) return "Loading people…"
    if (membersList.get()) return query.get() ? "No one matches." : "Everyone here is already in this chat."
    if (searchFailed.get()) return "Couldn't look for people."
    return query.get().trim().replace(/^@/, "").length < 2 ? "Type a name to find people." : "No one matches."
  })

  const toggle = (userId: UserID) => {
    const current = picked.peek()
    picked.set(current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId])
  }

  const listbox = new ListboxController({
    items: () => matches.get().map((c) => ({ id: c.userId, label: c.name, textValue: c.name })),
    selectionMode: "none",
    selectionFollowsFocus: false,
    activateOnHover: true,
    clickRunsAction: true,
    label: "People",
    onAction: (id) => toggle(id as UserID),
  })

  // A new query puts the cursor on the first match; people who come or move meanwhile leave it where it is.
  let cursorQuery: string | undefined
  const stopCursor: Dispose = effect(() => {
    const text = open.get() ? query.get() : undefined
    matches.get()
    untracked(() => listbox.syncActive(text === cursorQuery ? "keep" : "first"))
    cursorQuery = text
  })

  const pickedSignals = new Map<UserID, ReadSignal<boolean>>()
  const isPicked = (userId: UserID): ReadSignal<boolean> => {
    let cached = pickedSignals.get(userId)
    if (!cached) {
      cached = computed(() => picked.get().includes(userId))
      pickedSignals.set(userId, cached)
    }
    return cached
  }
  /** The picks as chips, in the order picked. */
  const pickedPeople = computed<readonly AddCandidate[]>(
    () => picked.get().flatMap((id) => {
      const candidate = candidateOf(id)
      return candidate ? [candidate] : []
    }),
    { equals: plainEqual },
  )

  const submit = (): boolean => {
    const ids = picked.peek()
    const active = listbox.activeId.peek() as UserID | null
    const chosen = ids.length > 0 ? ids : active !== null ? [active] : []
    if (chosen.length === 0) return false
    options.onAdd(chosen)
    close()
    return true
  }

  const close = () =>
    batch(() => {
      open.set(false)
      query.set("")
      picked.set([])
    })

  /** A key in the search field. Returns true when it was used. */
  const handleKey = (key: string): boolean => {
    switch (key) {
      case "ArrowDown":
        return listbox.handleKeyDown({ key: "ArrowDown" }, { typeahead: false })
      case "ArrowUp":
        return listbox.handleKeyDown({ key: "ArrowUp" }, { typeahead: false })
      case "Enter": {
        if (query.peek().trim() !== "") {
          const active = listbox.activeId.peek() as UserID | null
          if (active === null) return true
          batch(() => {
            if (!picked.peek().includes(active)) picked.set([...picked.peek(), active])
            query.set("")
          })
          return true
        }
        return options.embedded ? false : submit()
      }
      case "Backspace": {
        if (query.peek() !== "" || picked.peek().length === 0) return false
        picked.set(picked.peek().slice(0, -1))
        return true
      }
      case "Escape":
        if (!open.peek() || options.embedded) return false
        close()
        return true
      default:
        return false
    }
  }

  return {
    isOpen: open as ReadSignal<boolean>,
    query: query as ReadSignal<string>,
    picked: picked as ReadSignal<readonly UserID[]>,
    matches,
    loading,
    listbox,
    pickedPeople,
    isPicked,
    open: () => open.set(true),
    statusText,
    /** The picked people's IDs, in the order picked. */
    pickedIds: picked as ReadSignal<readonly UserID[]>,
    close,
    setQuery: (value: string) => query.set(value),
    toggle,
    /** Pick these again, as an earlier page had them. */
    restore: (people: readonly AddCandidate[]) => {
      for (const person of people) restored.set(person.userId, person)
      picked.set(people.map((person) => person.userId))
    },
    handleKey,
    submit,
    dispose: () => {
      stop()
      stopCursor()
      stopSearch()
      endSearch()
      stopChats()
      chats.peek()?.unsubscribe()
      members?.handle.unsubscribe()
      members = undefined
    },
  }
}
