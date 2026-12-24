use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperatorPolicy {
    owner_user_id: i64,
    allowed_user_ids: BTreeSet<i64>,
}

impl OperatorPolicy {
    pub fn owner_only(owner_user_id: i64) -> Self {
        Self {
            owner_user_id,
            allowed_user_ids: BTreeSet::from([owner_user_id]),
        }
    }

    pub fn from_allowed(
        owner_user_id: i64,
        allowed_user_ids: impl IntoIterator<Item = i64>,
    ) -> Result<Self, OperatorPolicyError> {
        if owner_user_id <= 0 {
            return Err(OperatorPolicyError::InvalidOwner);
        }
        let mut allowed_user_ids = allowed_user_ids.into_iter().collect::<BTreeSet<_>>();
        if allowed_user_ids.iter().any(|user_id| *user_id <= 0) {
            return Err(OperatorPolicyError::InvalidUser);
        }
        allowed_user_ids.insert(owner_user_id);
        Ok(Self {
            owner_user_id,
            allowed_user_ids,
        })
    }

    pub fn owner_user_id(&self) -> i64 {
        self.owner_user_id
    }

    pub fn allows(&self, user_id: i64) -> bool {
        self.allowed_user_ids.contains(&user_id)
    }

    pub fn add(&mut self, user_id: i64) -> bool {
        self.allowed_user_ids.insert(user_id)
    }

    pub fn remove(&mut self, user_id: i64) -> Result<bool, OperatorPolicyError> {
        if user_id == self.owner_user_id {
            return Err(OperatorPolicyError::CannotRemoveOwner);
        }
        Ok(self.allowed_user_ids.remove(&user_id))
    }

    pub fn allowed_user_ids(&self) -> impl Iterator<Item = i64> + '_ {
        self.allowed_user_ids.iter().copied()
    }
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum OperatorPolicyError {
    #[error("the bridge owner user ID must be positive")]
    InvalidOwner,
    #[error("operator user IDs must be positive")]
    InvalidUser,
    #[error("the bridge owner cannot be removed from the operator allowlist")]
    CannotRemoveOwner,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_is_seeded_and_cannot_be_removed() {
        let mut policy = OperatorPolicy::owner_only(7);
        assert!(policy.allows(7));
        assert_eq!(
            policy.remove(7),
            Err(OperatorPolicyError::CannotRemoveOwner)
        );
    }

    #[test]
    fn persisted_allowlist_is_validated_and_always_contains_owner() {
        let policy = OperatorPolicy::from_allowed(7, [8, 8]).expect("valid policy");
        assert_eq!(policy.allowed_user_ids().collect::<Vec<_>>(), [7, 8]);
        assert_eq!(
            OperatorPolicy::from_allowed(0, [8]),
            Err(OperatorPolicyError::InvalidOwner)
        );
        assert_eq!(
            OperatorPolicy::from_allowed(7, [-1]),
            Err(OperatorPolicyError::InvalidUser)
        );
    }
}
