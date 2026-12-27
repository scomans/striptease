//! What an installer offers in a setup, and whether that is still the same as at the last
//! installation (then its choices can be repeated without going through the wizard).
//!
//! The configuration's hash does not answer this: it changes with every description or
//! file path, and it stays the same when another mod makes a patch usable.

use crate::config::{Condition, ModuleConfig, TypeDescriptor};
use crate::eval::{Context, evaluate};
use crate::record::{Record, RecordSource};

/// Can `record` be installed again as it is? Only for choices made in the installer, when
/// it offers exactly what it offered then and the choices still lead to the same selection.
pub fn repeatable(cfg: &ModuleConfig, record: &Record, ctx: &dyn Context) -> bool {
    if record.source != RecordSource::Installer || !record.has_choices() {
        return false;
    }
    let now = Record::from_eval(cfg, &evaluate(cfg, ctx, &record.choices(cfg)));
    let same_offer = if record.offer.is_empty() {
        // Recorded before offers were: only certain if the setup has no say in them.
        record.config_hash == cfg.hash && !depends_on_setup(cfg)
    } else {
        record.offer == now.offer
    };
    same_offer && now.steps == record.steps
}

/// Do other mods or the game version decide which steps or options there are?
fn depends_on_setup(cfg: &ModuleConfig) -> bool {
    fn asks(c: &Condition) -> bool {
        match c {
            Condition::All(v) | Condition::Any(v) => v.iter().any(asks),
            Condition::File { .. } | Condition::Game { .. } => true,
            Condition::Flag { .. } | Condition::Always => false,
        }
    }
    cfg.steps.iter().any(|s| {
        s.visible.as_ref().is_some_and(asks)
            || s.groups.iter().flat_map(|g| &g.plugins).any(|p| {
                matches!(&p.type_descriptor, TypeDescriptor::Dynamic { patterns, .. }
                    if patterns.iter().any(|(c, _)| asks(c)))
            })
    })
}
