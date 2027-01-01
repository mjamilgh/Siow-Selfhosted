import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Ban,
  Check,
  Clock3,
  Inbox,
  Loader2,
  MessageSquare,
  RotateCw,
  Search,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber } from "../i18n";
import { socialErrorKey } from "../lib/socialError";
import type { FriendRequest, SocialUser, UserLookup } from "../lib/types";
import { Avatar } from "./Avatar";

type FriendsTab = "all" | "online" | "pending" | "blocked";

function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === "string" ? e : "";
}

function presenceLabel(t: ReturnType<typeof useT>, presence: string | null | undefined, online: boolean): string {
  const key = presence && presence !== "offline" ? presence : online ? "online" : "offline";
  return t(`presence.${key}`);
}

/** Add Friend panel: lookup by exact username, preview the account and act on the relationship. */
function AddFriendPanel() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const closeAddFriend = useStore((s) => s.closeAddFriend);
  const lookupUser = useStore((s) => s.lookupUser);
  const sendFriendRequest = useStore((s) => s.sendFriendRequest);
  const acceptFriendRequest = useStore((s) => s.acceptFriendRequest);
  const declineFriendRequest = useStore((s) => s.declineFriendRequest);
  const cancelFriendRequest = useStore((s) => s.cancelFriendRequest);
  const unblockUser = useStore((s) => s.unblockUser);
  const openDmWithUser = useStore((s) => s.openDmWithUser);
  const openProfile = useStore((s) => s.openProfile);

  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<string | null>(null);
  const [result, setResult] = useState<UserLookup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const runLookup = async (raw: string) => {
    const name = raw.trim().replace(/^@+/, "");
    if (!name) {
      setError(t("friends.errUsername"));
      setResult(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await lookupUser(name);
      setResult(res);
    } catch (e) {
      setResult(null);
      const rawErr = errMessage(e);
      setError(rawErr && /[a-zA-Z]/.test(rawErr) ? t(socialErrorKey(rawErr)) : t("friends.errNotFound"));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    void runLookup(username);
  };

  const patchResult = (patch: Partial<UserLookup>) => {
    setResult((cur) => (cur ? { ...cur, ...patch } : cur));
  };

  const doAction = async (kind: string, fn: () => Promise<void>) => {
    if (action) return;
    setAction(kind);
    try {
      await fn();
    } catch {
      // Store actions surface localized error toasts.
    } finally {
      setAction(null);
    }
  };

  const sendRequest = (target: UserLookup) =>
    doAction("send", async () => {
      await sendFriendRequest(target.user.username);
      try {
        const fresh = await lookupUser(target.user.username);
        setResult(fresh);
      } catch {
        patchResult({ relationship: "outgoing" });
      }
    });

  const accept = (target: UserLookup, requestId: number) =>
    doAction("accept", async () => {
      await acceptFriendRequest(requestId);
      patchResult({ relationship: "friends", request_id: null, conversation_id: null });
      void target;
    });

  const decline = (requestId: number) =>
    doAction("decline", async () => {
      await declineFriendRequest(requestId);
      patchResult({ relationship: "none", request_id: null });
    });

  const cancel = (requestId: number) =>
    doAction("cancel", async () => {
      await cancelFriendRequest(requestId);
      patchResult({ relationship: "none", request_id: null });
    });

  const unblock = (target: UserLookup) =>
    doAction("unblock", async () => {
      await unblockUser(target.user.id);
      patchResult({ relationship: "none" });
    });

  const user: SocialUser | null = result?.user ?? null;
  const relationship = result?.relationship ?? "none";
  const requestId = result?.request_id ?? null;

  return (
    <section className="friends-panel add-friend-panel" aria-labelledby="add-friend-title" data-testid="add-friend-panel">
      <div className="friends-panel-head">
        <button
          type="button"
          className="icon-btn"
          onClick={closeAddFriend}
          title={t("friends.backToList")}
          aria-label={t("friends.backToList")}
          data-testid="add-friend-back"
        >
          <ArrowLeft size={18} className="flip-rtl" aria-hidden="true" />
        </button>
        <div>
          <h2 id="add-friend-title">{t("friends.addFriend")}</h2>
          <p className="friends-panel-sub">{t("friends.addFriendHint")}</p>
        </div>
      </div>

      <form className="add-friend-form" onSubmit={onSubmit}>
        <label htmlFor="add-friend-username" className="visually-hidden">
          {t("friends.usernameLabel")}
        </label>
        <div className="add-friend-input-wrap">
          <span className="add-friend-at" aria-hidden="true">
            @
          </span>
          <input
            ref={inputRef}
            id="add-friend-username"
            type="text"
            className="input add-friend-input ltr"
            dir="ltr"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={64}
            placeholder={t("friends.usernamePlaceholder")}
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              if (error) setError(null);
            }}
            aria-label={t("friends.usernameLabel")}
            data-testid="add-friend-input"
          />
          <button
            type="submit"
            className="btn btn-primary add-friend-search-btn"
            disabled={busy || !username.trim()}
            data-testid="add-friend-search"
          >
            {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Search size={15} aria-hidden="true" />}
            {t("friends.search")}
          </button>
        </div>
      </form>

      {error && (
        <div className="friends-inline-error" role="alert" data-testid="add-friend-error">
          {error}
        </div>
      )}

      {result && user && (
        <div className="add-friend-preview" data-testid="add-friend-preview" data-relationship={relationship}>
          <button
            type="button"
            className="add-friend-avatar-btn"
            onClick={(e) => openProfile(user.id, e.currentTarget)}
            aria-label={`${t("profile.viewProfile")}: ${user.display_name}`}
          >
            <Avatar user={user} size={56} presence={user.presence} online={user.online} />
          </button>
          <div className="add-friend-preview-text">
            <div className="add-friend-name" dir="auto">
              {user.display_name}
            </div>
            <div className="add-friend-username ltr" dir="ltr">
              @{user.username}
            </div>
            <div className={`add-friend-presence presence-${user.presence || (user.online ? "online" : "offline")}`}>
              {presenceLabel(t, user.presence, user.online)}
            </div>
          </div>
          <div className="add-friend-actions">
            {relationship === "self" && (
              <span className="tag tag-system" data-testid="add-friend-self">
                {t("friends.thisIsYou")}
              </span>
            )}
            {relationship === "friends" && (
              <>
                <span className="tag tag-online">
                  <UserCheck size={12} aria-hidden="true" />
                  {t("friends.alreadyFriends")}
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void openDmWithUser(user.id)}
                  data-testid="add-friend-message"
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  {t("friends.message")}
                </button>
              </>
            )}
            {relationship === "incoming" && requestId != null && (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void accept(result, requestId)}
                  disabled={action !== null}
                  data-testid="add-friend-accept"
                >
                  {action === "accept" ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                  {t("friends.accept")}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void decline(requestId)}
                  disabled={action !== null}
                  data-testid="add-friend-decline"
                >
                  <X size={14} />
                  {t("friends.decline")}
                </button>
              </>
            )}
            {relationship === "outgoing" && (
              <>
                <span className="tag tag-warn">
                  <Clock3 size={12} aria-hidden="true" />
                  {t("friends.requestSent")}
                </span>
                {requestId != null && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void cancel(requestId)}
                    disabled={action !== null}
                    data-testid="add-friend-cancel"
                  >
                    {t("friends.cancelRequest")}
                  </button>
                )}
              </>
            )}
            {relationship === "blocked" && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void unblock(result)}
                disabled={action !== null}
                data-testid="add-friend-unblock"
              >
                {t("friends.unblock")}
              </button>
            )}
            {relationship === "none" && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void sendRequest(result)}
                disabled={action !== null}
                data-testid="add-friend-send"
              >
                {action === "send" ? (
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                ) : (
                  <UserPlus size={14} aria-hidden="true" />
                )}
                {t("friends.sendRequest")}
              </button>
            )}
          </div>
        </div>
      )}

      {!result && !busy && !error && (
        <div className="add-friend-empty" data-testid="add-friend-hint">
          <div className="add-friend-empty-icon">
            <Search size={26} aria-hidden="true" />
          </div>
          <h3>{t("friends.addFriendEmptyTitle")}</h3>
          <p>{t("friends.addFriendEmptyBody")}</p>
        </div>
      )}
    </section>
  );
}

function RequestRow({
  request,
  onAccept,
  onDecline,
  onCancel,
  busyKey,
}: {
  request: FriendRequest;
  onAccept: (r: FriendRequest) => void;
  onDecline: (r: FriendRequest) => void;
  onCancel: (r: FriendRequest) => void;
  busyKey: string | null;
}) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const openProfile = useStore((s) => s.openProfile);
  const u = request.user;
  const incoming = request.direction === "incoming";
  const busy = busyKey !== null && busyKey.endsWith(`:${request.id}`);
  return (
    <li className="friend-row request-row" data-testid={`request-row-${request.id}`} data-direction={request.direction}>
      <button
        type="button"
        className="friend-avatar-btn"
        onClick={(e) => openProfile(u.id, e.currentTarget)}
        aria-label={`${t("profile.viewProfile")}: ${u.display_name}`}
      >
        <Avatar user={u} size={40} presence={u.presence} online={u.online} />
      </button>
      <div className="friend-row-text">
        <div className="friend-row-name-line">
          <span className="friend-name" dir="auto">
            {u.display_name}
          </span>
          <span className="friend-username ltr" dir="ltr">
            @{u.username}
          </span>
        </div>
        <div className="friend-row-sub">
          <span className="friend-request-direction">
            {incoming ? t("friends.incomingRequest") : t("friends.outgoingRequest")}
          </span>
          <span className="friend-dot" aria-hidden="true">
            ·
          </span>
          <span className={`presence-text presence-${u.presence || (u.online ? "online" : "offline")}`}>
            {presenceLabel(t, u.presence, u.online)}
          </span>
        </div>
      </div>
      <div className="friend-actions">
        {incoming ? (
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onAccept(request)}
              disabled={busy}
              data-testid={`request-accept-${request.id}`}
              aria-label={`${t("friends.accept")}: ${u.display_name}`}
            >
              {busyKey === `accept:${request.id}` ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
              {t("friends.accept")}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onDecline(request)}
              disabled={busy}
              data-testid={`request-decline-${request.id}`}
              aria-label={`${t("friends.decline")}: ${u.display_name}`}
            >
              <X size={14} />
              {t("friends.decline")}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onCancel(request)}
            disabled={busy}
            data-testid={`request-cancel-${request.id}`}
            aria-label={`${t("friends.cancelRequest")}: ${u.display_name}`}
          >
            {busyKey === `cancel:${request.id}` ? <Loader2 size={14} className="spin" /> : <Clock3 size={14} />}
            {t("friends.cancelRequest")}
          </button>
        )}
      </div>
    </li>
  );
}

/** Friends home: All / Online / Pending / Blocked lists, search, profile previews and actions. */
export function FriendsView() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const friends = useStore((s) => s.friends);
  const friendsLoading = useStore((s) => s.friendsLoading);
  const friendsError = useStore((s) => s.friendsError);
  const addFriendOpen = useStore((s) => s.addFriendOpen);
  const refreshFriends = useStore((s) => s.refreshFriends);
  const openDmWithUser = useStore((s) => s.openDmWithUser);
  const openProfile = useStore((s) => s.openProfile);
  const removeFriend = useStore((s) => s.removeFriend);
  const blockUser = useStore((s) => s.blockUser);
  const unblockUser = useStore((s) => s.unblockUser);
  const acceptFriendRequest = useStore((s) => s.acceptFriendRequest);
  const declineFriendRequest = useStore((s) => s.declineFriendRequest);
  const cancelFriendRequest = useStore((s) => s.cancelFriendRequest);

  const [tab, setTab] = useState<FriendsTab>("all");
  const [query, setQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const runAction = useCallback(async (key: string, fn: () => Promise<void>) => {
    if (busyKey) return;
    setBusyKey(key);
    try {
      await fn();
    } catch {
      // Errors are surfaced via localized toasts from the store.
    } finally {
      setBusyKey(null);
    }
  }, [busyKey]);

  const normalizedQuery = query.trim().toLowerCase();
  const matches = useCallback(
    (u: SocialUser) =>
      !normalizedQuery ||
      u.display_name.toLowerCase().includes(normalizedQuery) ||
      u.username.toLowerCase().includes(normalizedQuery),
    [normalizedQuery]
  );

  const friendsList = useMemo(
    () => friends.friends.filter((f) => matches(f.user)),
    [friends.friends, matches]
  );
  const onlineFriends = useMemo(
    () => friends.friends.filter((f) => f.user.online && matches(f.user)),
    [friends.friends, matches]
  );
  const incoming = useMemo(
    () => friends.incoming.filter((r) => matches(r.user)),
    [friends.incoming, matches]
  );
  const outgoing = useMemo(
    () => friends.outgoing.filter((r) => matches(r.user)),
    [friends.outgoing, matches]
  );
  const blocked = useMemo(
    () => friends.blocked.filter((b) => matches(b.user)),
    [friends.blocked, matches]
  );

  const pendingCount = friends.incoming.length + friends.outgoing.length;
  const hasAnyFriends = friends.friends.length > 0;

  const startDm = (userId: string) => {
    void openDmWithUser(userId);
  };

  const tabs: { key: FriendsTab; label: string; count: number }[] = [
    { key: "all", label: t("friends.tabAll"), count: friends.friends.length },
    { key: "online", label: t("friends.tabOnline"), count: friends.friends.filter((f) => f.user.online).length },
    { key: "pending", label: t("friends.tabPending"), count: pendingCount },
    { key: "blocked", label: t("friends.tabBlocked"), count: friends.blocked.length },
  ];

  return (
    <div className="friends-view" data-testid="friends-view">
      {addFriendOpen ? (
        <AddFriendPanel />
      ) : (
        <>
          <header className="friends-head">
            <div className="friends-head-title">
              <Users size={20} aria-hidden="true" />
              <h2>{t("friends.title")}</h2>
              {friends.friends.length > 0 && (
                <span className="friends-head-count">
                  {t("friends.friendCount", { count: formatNumber(friends.friends.length, lang) })}
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm friends-head-add"
              onClick={() => useStore.getState().openAddFriend()}
              data-testid="friends-add-btn"
            >
              <UserPlus size={15} aria-hidden="true" />
              {t("friends.addFriend")}
            </button>
          </header>

          <div className="friends-toolbar">
            <div className="friends-tabs" role="tablist" aria-label={t("friends.tabsLabel")}>
              {tabs.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  id={`friends-tab-${item.key}`}
                  aria-selected={tab === item.key}
                  aria-controls="friends-tabpanel"
                  className={`friends-tab ${tab === item.key ? "active" : ""}`}
                  onClick={() => setTab(item.key)}
                  data-testid={`friends-tab-${item.key}`}
                >
                  <span>{item.label}</span>
                  {item.count > 0 && (
                    <span className={`friends-tab-count ${item.key === "pending" ? "is-alert" : ""}`}>
                      {formatNumber(item.count, lang)}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <div className="friends-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                className="friends-search-input"
                placeholder={t("friends.searchFriends")}
                aria-label={t("friends.searchFriends")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                data-testid="friends-search-input"
              />
            </div>
          </div>

          <div
            className="friends-list-wrap"
            id="friends-tabpanel"
            role="tabpanel"
            aria-labelledby={`friends-tab-${tab}`}
            data-testid="friends-tabpanel"
            data-tab={tab}
          >
            {friendsError && friendsLoading && (
              <div className="friends-error" role="alert">
                <span>{friendsError}</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void refreshFriends().catch(() => {})}
                >
                  <RotateCw size={14} aria-hidden="true" />
                  {t("common.retry")}
                </button>
              </div>
            )}
            {friendsLoading && !hasAnyFriends && friends.incoming.length === 0 && friends.outgoing.length === 0 && friends.blocked.length === 0 && (
              <div className="friends-state" data-testid="friends-loading">
                <Loader2 size={24} className="spin" aria-hidden="true" />
                <span>{t("friends.loading")}</span>
              </div>
            )}

            {!friendsLoading && tab === "all" && (
              <>
                {friendsList.length === 0 ? (
                  <div className="friends-state" data-testid="friends-empty-all">
                    <div className="friends-state-icon">
                      <Users size={28} aria-hidden="true" />
                    </div>
                    <h3>{normalizedQuery ? t("friends.noSearchResults") : t("friends.emptyTitle")}</h3>
                    {!normalizedQuery && <p>{t("friends.emptyBody")}</p>}
                    {!normalizedQuery && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => useStore.getState().openAddFriend()}
                      >
                        <UserPlus size={15} aria-hidden="true" />
                        {t("friends.addFriend")}
                      </button>
                    )}
                  </div>
                ) : (
                  <ul className="friends-list" aria-label={t("friends.tabAll")}>
                    {friendsList.map((entry) => {
                      const u = entry.user;
                      return (
                        <li key={u.id} className="friend-row" data-testid={`friend-row-${u.id}`} data-user-id={u.id}>
                          <button
                            type="button"
                            className="friend-avatar-btn"
                            onClick={(e) => openProfile(u.id, e.currentTarget)}
                            aria-label={`${t("profile.viewProfile")}: ${u.display_name}`}
                          >
                            <Avatar user={u} size={40} presence={u.presence} online={u.online} />
                          </button>
                          <div className="friend-row-text">
                            <div className="friend-row-name-line">
                              <span className="friend-name" dir="auto">
                                {u.display_name}
                              </span>
                              <span className="friend-username ltr" dir="ltr">
                                @{u.username}
                              </span>
                            </div>
                            <div className="friend-row-sub">
                              <span className={`presence-text presence-${u.presence || (u.online ? "online" : "offline")}`}>
                                {presenceLabel(t, u.presence, u.online)}
                              </span>
                            </div>
                          </div>
                          <div className="friend-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm friend-message-btn"
                              onClick={() => startDm(u.id)}
                              data-testid={`friend-message-${u.id}`}
                              aria-label={`${t("friends.message")}: ${u.display_name}`}
                            >
                              <MessageSquare size={14} aria-hidden="true" />
                              <span>{t("friends.message")}</span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn friend-action-remove"
                              onClick={() => void runAction(`remove:${u.id}`, () => removeFriend(u.id))}
                              disabled={busyKey !== null}
                              title={t("friends.remove")}
                              aria-label={`${t("friends.remove")}: ${u.display_name}`}
                              data-testid={`friend-remove-${u.id}`}
                            >
                              {busyKey === `remove:${u.id}` ? (
                                <Loader2 size={16} className="spin" aria-hidden="true" />
                              ) : (
                                <UserMinus size={16} aria-hidden="true" />
                              )}
                            </button>
                            <button
                              type="button"
                              className="icon-btn friend-action-block danger"
                              onClick={() => void runAction(`block:${u.id}`, () => blockUser(u.id))}
                              disabled={busyKey !== null}
                              title={t("friends.block")}
                              aria-label={`${t("friends.block")}: ${u.display_name}`}
                              data-testid={`friend-block-${u.id}`}
                            >
                              {busyKey === `block:${u.id}` ? (
                                <Loader2 size={16} className="spin" aria-hidden="true" />
                              ) : (
                                <Ban size={16} aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}

            {!friendsLoading && tab === "online" && (
              <>
                {onlineFriends.length === 0 ? (
                  <div className="friends-state" data-testid="friends-empty-online">
                    <div className="friends-state-icon">
                      <Users size={28} aria-hidden="true" />
                    </div>
                    <h3>{t("friends.noOnlineTitle")}</h3>
                    <p>{t("friends.noOnlineBody")}</p>
                  </div>
                ) : (
                  <ul className="friends-list" aria-label={t("friends.tabOnline")}>
                    {onlineFriends.map((entry) => {
                      const u = entry.user;
                      return (
                        <li key={u.id} className="friend-row" data-testid={`online-friend-row-${u.id}`} data-user-id={u.id}>
                          <button
                            type="button"
                            className="friend-avatar-btn"
                            onClick={(e) => openProfile(u.id, e.currentTarget)}
                            aria-label={`${t("profile.viewProfile")}: ${u.display_name}`}
                          >
                            <Avatar user={u} size={40} presence={u.presence} online={u.online} />
                          </button>
                          <div className="friend-row-text">
                            <div className="friend-row-name-line">
                              <span className="friend-name" dir="auto">
                                {u.display_name}
                              </span>
                              <span className="friend-username ltr" dir="ltr">
                                @{u.username}
                              </span>
                            </div>
                            <div className="friend-row-sub">
                              <span className={`presence-text presence-${u.presence || "online"}`}>
                                {presenceLabel(t, u.presence, u.online)}
                              </span>
                            </div>
                          </div>
                          <div className="friend-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm friend-message-btn"
                              onClick={() => startDm(u.id)}
                              data-testid={`online-friend-message-${u.id}`}
                              aria-label={`${t("friends.message")}: ${u.display_name}`}
                            >
                              <MessageSquare size={14} aria-hidden="true" />
                              <span>{t("friends.message")}</span>
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}

            {!friendsLoading && tab === "pending" && (
              <>
                {incoming.length === 0 && outgoing.length === 0 ? (
                  <div className="friends-state" data-testid="friends-empty-pending">
                    <div className="friends-state-icon">
                      <Inbox size={28} aria-hidden="true" />
                    </div>
                    <h3>{t("friends.noPendingTitle")}</h3>
                    <p>{t("friends.noPendingBody")}</p>
                  </div>
                ) : (
                  <div className="requests-sections">
                    {incoming.length > 0 && (
                      <section className="requests-section" aria-label={t("friends.incomingTitle")}>
                        <h3 className="requests-heading">
                          {t("friends.incomingTitle")}
                          <span className="friends-tab-count is-alert">{formatNumber(incoming.length, lang)}</span>
                        </h3>
                        <ul className="friends-list">
                          {incoming.map((r) => (
                            <RequestRow
                              key={r.id}
                              request={r}
                              busyKey={busyKey}
                              onAccept={(req) =>
                                void runAction(`accept:${req.id}`, () => acceptFriendRequest(req.id))
                              }
                              onDecline={(req) =>
                                void runAction(`decline:${req.id}`, () => declineFriendRequest(req.id))
                              }
                              onCancel={() => {}}
                            />
                          ))}
                        </ul>
                      </section>
                    )}
                    {outgoing.length > 0 && (
                      <section className="requests-section" aria-label={t("friends.outgoingTitle")}>
                        <h3 className="requests-heading">
                          {t("friends.outgoingTitle")}
                          <span className="friends-tab-count">{formatNumber(outgoing.length, lang)}</span>
                        </h3>
                        <ul className="friends-list">
                          {outgoing.map((r) => (
                            <RequestRow
                              key={r.id}
                              request={r}
                              busyKey={busyKey}
                              onAccept={() => {}}
                              onDecline={() => {}}
                              onCancel={(req) =>
                                void runAction(`cancel:${req.id}`, () => cancelFriendRequest(req.id))
                              }
                            />
                          ))}
                        </ul>
                      </section>
                    )}
                  </div>
                )}
              </>
            )}

            {!friendsLoading && tab === "blocked" && (
              <>
                {blocked.length === 0 ? (
                  <div className="friends-state" data-testid="friends-empty-blocked">
                    <div className="friends-state-icon">
                      <Ban size={28} aria-hidden="true" />
                    </div>
                    <h3>{t("friends.noBlockedTitle")}</h3>
                    <p>{t("friends.noBlockedBody")}</p>
                  </div>
                ) : (
                  <ul className="friends-list" aria-label={t("friends.tabBlocked")}>
                    {blocked.map((entry) => {
                      const u = entry.user;
                      return (
                        <li key={u.id} className="friend-row blocked-row" data-testid={`blocked-row-${u.id}`} data-user-id={u.id}>
                          <Avatar user={u} size={40} />
                          <div className="friend-row-text">
                            <div className="friend-row-name-line">
                              <span className="friend-name" dir="auto">
                                {u.display_name}
                              </span>
                              <span className="friend-username ltr" dir="ltr">
                                @{u.username}
                              </span>
                            </div>
                            <div className="friend-row-sub">{t("friends.blockedNotice")}</div>
                          </div>
                          <div className="friend-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => void runAction(`unblock:${u.id}`, () => unblockUser(u.id))}
                              disabled={busyKey !== null}
                              data-testid={`unblock-${u.id}`}
                            >
                              {t("friends.unblock")}
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
