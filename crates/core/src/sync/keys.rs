//! Bucket identity: which sequence an update belongs to.

use inline_protocol::proto;

/// The peer a chat bucket is addressed by. A DM is addressed by the other
/// user, a thread by its chat.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChatPeer {
    /// A direct-message chat, by the other user.
    User(i64),
    /// A group chat or thread.
    Chat(i64),
}

/// One server update sequence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BucketKey {
    /// The signed-in user's own bucket: dialogs, settings, membership.
    User,
    /// A space's bucket: members, profile, settings.
    Space(i64),
    /// A chat's bucket: messages, reactions, participants.
    Chat(ChatPeer),
}

impl BucketKey {
    /// The wire form for `getUpdates`.
    pub fn to_proto(self) -> proto::UpdateBucket {
        use proto::update_bucket::Type;
        let r#type = match self {
            Self::User => Type::User(proto::UpdateBucketUser {}),
            Self::Space(space_id) => Type::Space(proto::UpdateBucketSpace { space_id }),
            Self::Chat(peer) => {
                let r#type = match peer {
                    ChatPeer::User(user_id) => {
                        proto::input_peer::Type::User(proto::InputPeerUser { user_id })
                    }
                    ChatPeer::Chat(chat_id) => {
                        proto::input_peer::Type::Chat(proto::InputPeerChat { chat_id })
                    }
                };
                Type::Chat(proto::UpdateBucketChat {
                    peer_id: Some(proto::InputPeer {
                        r#type: Some(r#type),
                    }),
                })
            }
        };
        proto::UpdateBucket {
            r#type: Some(r#type),
        }
    }
}

/// How a live update is routed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Routing {
    /// A hint that a bucket has news through `target` (`None`: latest).
    Hint {
        bucket: BucketKey,
        target: Option<i64>,
    },
    /// A sequenced update for a bucket.
    Sequenced { bucket: BucketKey, seq: i64 },
    /// An unsequenced update applied as it arrives.
    Direct,
    /// A sequenced update this build cannot read; state discovery finds the
    /// bucket instead.
    Unknown,
    /// Nothing to do: an unsequenced update this build cannot read, or a hint
    /// that names no bucket.
    Ignore,
}

pub(crate) fn route(update: &proto::Update) -> Routing {
    use proto::update::Update;
    let seq = seq_of(update);
    let Some(kind) = update.update.as_ref() else {
        return if seq > 0 {
            Routing::Unknown
        } else {
            Routing::Ignore
        };
    };
    let hint = |bucket, update_seq: i32| Routing::Hint {
        bucket,
        target: (update_seq != 0).then_some(i64::from(update_seq)),
    };
    match kind {
        Update::ChatHasNewUpdates(value) => match chat_hint_key(value) {
            Some(bucket) => hint(bucket, value.update_seq),
            None => Routing::Ignore,
        },
        Update::SpaceHasNewUpdates(value) => {
            hint(BucketKey::Space(value.space_id), value.update_seq)
        }
        Update::UserHasNewUpdates(value) => hint(BucketKey::User, value.update_seq),
        // Joining a chat is announced in the user bucket at this sequence.
        Update::UserAddedToChat(_) if seq > 0 => Routing::Hint {
            bucket: BucketKey::User,
            target: Some(seq),
        },
        _ => match bucket_of(update) {
            Some(bucket) if seq > 0 => Routing::Sequenced { bucket, seq },
            _ => Routing::Direct,
        },
    }
}

pub(crate) fn seq_of(update: &proto::Update) -> i64 {
    i64::from(update.seq.unwrap_or_default())
}

/// The bucket and sequence an update makes durable, if it is sequenced.
pub fn sequence_of(update: &proto::Update) -> Option<(BucketKey, i64)> {
    match route(update) {
        Routing::Sequenced { bucket, seq } => Some((bucket, seq)),
        Routing::Hint {
            bucket,
            target: Some(seq),
        } => Some((bucket, seq)),
        _ => None,
    }
}

/// The bucket a sequenced update belongs to.
pub fn bucket_of(update: &proto::Update) -> Option<BucketKey> {
    use proto::update::Update;
    match update.update.as_ref()? {
        Update::NewMessage(value) => chat_bucket(value.message.as_ref()?.peer_id.as_ref()?),
        Update::EditMessage(value) => chat_bucket(value.message.as_ref()?.peer_id.as_ref()?),
        Update::DeleteMessages(value) => chat_bucket(value.peer_id.as_ref()?),
        Update::ClearChatHistory(value) => match value.target.as_ref()? {
            proto::update_clear_chat_history::Target::PeerId(peer) => chat_bucket(peer),
            proto::update_clear_chat_history::Target::SpaceId(space_id) => {
                Some(BucketKey::Space(*space_id))
            }
        },
        Update::MessageAttachment(value) => chat_bucket(value.peer_id.as_ref()?),
        Update::UpdateReaction(value) => value.reaction.as_ref().map(|r| chat(r.chat_id)),
        Update::DeleteReaction(value) => Some(chat(value.chat_id)),
        Update::DeleteChat(value) => chat_bucket(value.peer_id.as_ref()?),
        Update::MarkAsUnread(_) | Update::UserAddedToChat(_) | Update::UserRemovedFromChat(_) => {
            Some(BucketKey::User)
        }
        Update::SpaceMemberAdd(value) => value.member.as_ref().map(|m| BucketKey::Space(m.space_id)),
        Update::SpaceMemberDelete(value) => Some(BucketKey::Space(value.space_id)),
        Update::SpaceMemberUpdate(value) => {
            value.member.as_ref().map(|m| BucketKey::Space(m.space_id))
        }
        Update::JoinSpace(_)
        | Update::UpdateUserStatus(_)
        | Update::UpdateUserSettings(_)
        | Update::UpdatedUser(_)
        | Update::ChatPermissions(_)
        | Update::DialogArchived(_)
        | Update::DialogNotificationSettings(_)
        | Update::DialogFollowMode(_)
        | Update::DialogCollapsedMaxId(_)
        | Update::UpdateReadMaxId(_)
        | Update::UnreadActivity(_)
        | Update::ChatOpen(_)
        // Each control is one command. Applied outside the bucket, the cursor
        // stays behind it and the next catch-up runs it a second time.
        | Update::AgentSessionControl(_) => Some(BucketKey::User),
        Update::NewChat(value) => chat_bucket(value.chat.as_ref()?.peer_id.as_ref()?),
        Update::ChatMoved(value) => chat_bucket(value.chat.as_ref()?.peer_id.as_ref()?),
        Update::ParticipantAdd(value) => Some(chat(value.chat_id)),
        Update::ParticipantDelete(value) => Some(chat(value.chat_id)),
        Update::ParticipantGroupAdd(value) => Some(chat(value.chat_id)),
        Update::ParticipantGroupDelete(value) => Some(chat(value.chat_id)),
        Update::ChatVisibility(value) => Some(chat(value.chat_id)),
        Update::ChatInfo(value) => Some(chat(value.chat_id)),
        Update::PinnedMessages(value) => chat_bucket(value.peer_id.as_ref()?),
        Update::ChatSkipPts(value) => Some(chat(value.chat_id)),
        Update::SpaceProfile(value) => Some(BucketKey::Space(value.space_id)),
        Update::SpaceSettings(value) => Some(BucketKey::Space(value.space_id)),
        _ => None,
    }
}

fn chat_hint_key(hint: &proto::UpdateChatHasNewUpdates) -> Option<BucketKey> {
    hint.peer_id
        .as_ref()
        .and_then(chat_bucket)
        .or_else(|| (hint.chat_id != 0).then(|| chat(hint.chat_id)))
}

fn chat_bucket(peer: &proto::Peer) -> Option<BucketKey> {
    Some(BucketKey::Chat(match peer.r#type.as_ref()? {
        proto::peer::Type::User(user) => ChatPeer::User(user.user_id),
        proto::peer::Type::Chat(chat) => ChatPeer::Chat(chat.chat_id),
    }))
}

fn chat(chat_id: i64) -> BucketKey {
    BucketKey::Chat(ChatPeer::Chat(chat_id))
}
