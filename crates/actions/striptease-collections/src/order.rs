//! From rules to a list. A rule "A after B" makes A win over B, so A gets the higher
//! priority. Mods no rule orders keep the order of the manifest, which makes the result the
//! same every time. Rules that contradict each other are dropped one by one, weakest first,
//! and reported.

use std::cmp::Reverse;
use std::collections::{BTreeSet, BinaryHeap, HashMap, HashSet};

use serde::Serialize;

use crate::manifest::{Manifest, Member, Reference};

/// `(before, after)`: positions in the list being sorted.
pub type Edge = (usize, usize);

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    /// In the manifest's order, without duplicates.
    pub edges: Vec<Edge>,
    /// Rules that name a mod the collection does not have, or not clearly.
    pub unresolved: usize,
}

/// Finds the members a reference can mean.
struct Index<'a> {
    members: &'a [Member],
    by_tag: HashMap<&'a str, usize>,
    by_md5: HashMap<String, Vec<usize>>,
    by_file: HashMap<(String, String), Vec<usize>>,
    by_name: HashMap<&'a str, Vec<usize>>,
}

impl<'a> Index<'a> {
    fn new(members: &'a [Member]) -> Self {
        let mut ix = Index {
            members,
            by_tag: HashMap::new(),
            by_md5: HashMap::new(),
            by_file: HashMap::new(),
            by_name: HashMap::new(),
        };
        for (i, m) in members.iter().enumerate() {
            let s = &m.source;
            if !s.tag.is_empty() {
                ix.by_tag.entry(&s.tag).or_insert(i);
            }
            if !s.md5.is_empty() {
                ix.by_md5.entry(s.md5.to_lowercase()).or_default().push(i);
            }
            if s.file_id > 0 {
                let key = (s.mod_id.to_string(), s.file_id.to_string());
                ix.by_file.entry(key).or_default().push(i);
            }
            let names: BTreeSet<&str> = [&s.logical_filename, &s.file_expression, &m.name]
                .into_iter()
                .map(String::as_str)
                .filter(|n| !n.is_empty())
                .collect();
            for n in names {
                ix.by_name.entry(n).or_default().push(i);
            }
        }
        ix
    }

    /// The best kind of evidence that finds a mod decides, like in Vortex: the tag, the
    /// file itself, then names. Several mods can be the same file (installed twice with
    /// other choices); then the version has to tell them apart.
    fn find(&self, r: &Reference) -> Option<usize> {
        if let Some(&i) = self.by_tag.get(r.tag.as_str()) {
            return Some(i);
        }
        let file = (r.repo.mod_id.clone(), r.repo.file_id.clone());
        let hits = self
            .by_md5
            .get(&r.file_md5.to_lowercase())
            .or_else(|| self.by_file.get(&file))
            .or_else(|| self.by_name.get(r.logical_file_name.as_str()))
            .or_else(|| self.by_name.get(r.file_expression.as_str()))
            .cloned()
            .unwrap_or_else(|| self.matching(&r.file_expression));
        if let [one] = hits[..] {
            return Some(one);
        }
        let version = r.version_match.split('+').next().unwrap_or_default();
        let mut same = hits
            .into_iter()
            .filter(|&i| self.members[i].version == version);
        same.next().filter(|_| same.next().is_none())
    }

    /// Members whose file name matches a pattern with `*` and `?`.
    fn matching(&self, pattern: &str) -> Vec<usize> {
        if !pattern.contains(['*', '?']) {
            return Vec::new();
        }
        let hit = |m: &Member| {
            [&m.source.logical_filename, &m.source.file_expression]
                .iter()
                .any(|n| !n.is_empty() && glob(pattern.as_bytes(), n.as_bytes()))
        };
        (0..self.members.len())
            .filter(|&i| hit(&self.members[i]))
            .collect()
    }
}

fn glob(pattern: &[u8], text: &[u8]) -> bool {
    let (mut p, mut t) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while t < text.len() {
        match pattern.get(p) {
            Some(b'*') => {
                star = Some((p, t));
                p += 1;
            }
            Some(&c) if c == b'?' || c == text[t] => {
                p += 1;
                t += 1;
            }
            _ => {
                let Some((sp, st)) = star else { return false };
                star = Some((sp, st + 1));
                p = sp + 1;
                t = st + 1;
            }
        }
    }
    pattern[p..].iter().all(|&c| c == b'*')
}

/// The manifest's order rules between its mods (positions in `mods`).
pub fn rules(m: &Manifest) -> Rules {
    let index = Index::new(&m.mods);
    let mut out = Rules::default();
    let mut seen = HashSet::new();
    for r in &m.mod_rules {
        let after = match r.kind.as_str() {
            "after" => true,
            "before" => false,
            _ => continue,
        };
        let (Some(s), Some(d)) = (index.find(&r.source), index.find(&r.reference)) else {
            out.unresolved += 1;
            continue;
        };
        let edge = if after { (d, s) } else { (s, d) };
        if s != d && seen.insert(edge) {
            out.edges.push(edge);
        }
    }
    out
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Sorted {
    /// Lowest priority first.
    pub order: Vec<usize>,
    /// Rules left out because they contradict stronger ones.
    pub dropped: Vec<Edge>,
}

/// Sorts `0..n` so that every edge holds. Earlier edges are stronger: of a cycle, the last
/// one is dropped.
pub fn sort(n: usize, edges: &[Edge]) -> Sorted {
    let mut out: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut incoming: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); n];
    for (e, &(a, b)) in edges.iter().enumerate() {
        out[a].push(e);
        incoming[b].insert(e);
    }
    let mut ready: BinaryHeap<Reverse<usize>> = (0..n)
        .filter(|&i| incoming[i].is_empty())
        .map(Reverse)
        .collect();
    let mut done = vec![false; n];
    let mut first_open = 0;
    let mut sorted = Sorted::default();
    while sorted.order.len() < n {
        if let Some(Reverse(i)) = ready.pop() {
            done[i] = true;
            sorted.order.push(i);
            for &e in &out[i] {
                let to = edges[e].1;
                if incoming[to].remove(&e) && incoming[to].is_empty() {
                    ready.push(Reverse(to));
                }
            }
            continue;
        }
        // Everything left waits for something: walking back from any of them must run into
        // a cycle.
        while done[first_open] {
            first_open += 1;
        }
        let weakest = cycle_from(first_open, edges, &incoming)
            .into_iter()
            .max()
            .expect("a cycle has edges");
        let to = edges[weakest].1;
        incoming[to].remove(&weakest);
        sorted.dropped.push(edges[weakest]);
        if incoming[to].is_empty() {
            ready.push(Reverse(to));
        }
    }
    sorted
}

/// The edges of a cycle found by following incoming edges from `start`.
fn cycle_from(start: usize, edges: &[Edge], incoming: &[BTreeSet<usize>]) -> Vec<usize> {
    let mut at = start;
    let mut path: Vec<usize> = Vec::new();
    let mut entered: HashMap<usize, usize> = HashMap::new();
    loop {
        if let Some(&from) = entered.get(&at) {
            return path.split_off(from);
        }
        entered.insert(at, path.len());
        let e = *incoming[at].first().expect("a blocked mod has a rule");
        path.push(e);
        at = edges[e].0;
    }
}

/// Of the pairs, those no chain of rules orders.
pub fn unordered(n: usize, edges: &[Edge], pairs: &[Edge]) -> Vec<Edge> {
    let mut next: Vec<Vec<usize>> = vec![Vec::new(); n];
    for &(a, b) in edges {
        next[a].push(b);
    }
    let mut reach: HashMap<usize, Vec<bool>> = HashMap::new();
    let mut reaches = |from: usize, to: usize| {
        reach.entry(from).or_insert_with(|| {
            let mut seen = vec![false; n];
            let mut stack = vec![from];
            while let Some(i) = stack.pop() {
                for &j in &next[i] {
                    if !std::mem::replace(&mut seen[j], true) {
                        stack.push(j);
                    }
                }
            }
            seen
        })[to]
    };
    pairs
        .iter()
        .copied()
        .filter(|&(a, b)| !reaches(a, b) && !reaches(b, a))
        .collect()
}

/// Edges that keep what the user moved: `installed` is the order the collection had set,
/// `current` the one now (both the same mods). Every moved mod stays right after the mod
/// that is before it now and right before the one after it.
pub fn moved_by_user(installed: &[usize], current: &[usize]) -> Vec<Edge> {
    let at: HashMap<usize, usize> = installed.iter().enumerate().map(|(p, &i)| (i, p)).collect();
    let places: Vec<usize> = current.iter().map(|i| at[i]).collect();
    let kept = longest_increasing(&places);
    let mut out = Vec::new();
    for (p, &i) in current.iter().enumerate().filter(|(p, _)| !kept[*p]) {
        if p > 0 {
            out.push((current[p - 1], i));
        }
        if let Some(&next) = current.get(p + 1)
            && kept[p + 1]
        {
            out.push((i, next));
        }
    }
    out
}

/// Which elements are in a longest increasing subsequence.
fn longest_increasing(v: &[usize]) -> Vec<bool> {
    // Position of the smallest last element per length, and each element's predecessor.
    let mut tails: Vec<usize> = Vec::new();
    let mut before: Vec<Option<usize>> = vec![None; v.len()];
    for (i, x) in v.iter().enumerate() {
        let k = tails.partition_point(|&t| v[t] < *x);
        before[i] = k.checked_sub(1).map(|k| tails[k]);
        if k == tails.len() {
            tails.push(i);
        } else {
            tails[k] = i;
        }
    }
    let mut keep = vec![false; v.len()];
    let mut at = tails.last().copied();
    while let Some(i) = at {
        keep[i] = true;
        at = before[i];
    }
    keep
}

/// The user's moves as names: those since `installed`, and of the `earlier` ones those that
/// still hold. Names that are not in both lists do not count.
pub fn users_moves(
    installed: &[String],
    current: &[String],
    earlier: &[(String, String)],
) -> Vec<(String, String)> {
    let now: HashMap<&String, usize> = current.iter().enumerate().map(|(i, n)| (n, i)).collect();
    let then: Vec<&String> = installed.iter().filter(|n| now.contains_key(n)).collect();
    let places: HashMap<&String, usize> = then.iter().enumerate().map(|(i, &n)| (n, i)).collect();
    let order: Vec<usize> = current
        .iter()
        .filter_map(|n| places.get(n).copied())
        .collect();
    let name = |i: usize| then[i].clone();
    let mut out: Vec<(String, String)> =
        moved_by_user(&(0..then.len()).collect::<Vec<_>>(), &order)
            .into_iter()
            .map(|(a, b)| (name(a), name(b)))
            .collect();
    for (a, b) in earlier {
        if let (Some(x), Some(y)) = (now.get(a), now.get(b))
            && x < y
            && !out.iter().any(|(c, d)| (c, d) == (a, b))
        {
            out.push((a.clone(), b.clone()));
        }
    }
    out
}

/// Sorts `names` by the user's moves first, then by `rules` (positions in `names`).
pub fn arrange(names: &[String], user: &[(String, String)], rules: &[Edge]) -> Sorted {
    let at: HashMap<&String, usize> = names.iter().enumerate().map(|(i, n)| (n, i)).collect();
    let mut edges: Vec<Edge> = user
        .iter()
        .filter_map(|(a, b)| Some((*at.get(a)?, *at.get(b)?)))
        .collect();
    edges.extend(rules);
    sort(names.len(), &edges)
}

/// Puts a sorted set of names back into a list with others in it: the others stay behind
/// the name they are behind now (at the front if there is none).
pub fn merge(list: &[String], sorted: &[String]) -> Vec<String> {
    let ours: HashSet<&String> = sorted.iter().collect();
    let mut front = Vec::new();
    let mut behind: HashMap<&String, Vec<String>> = HashMap::new();
    let mut last = None;
    for name in list {
        if ours.contains(name) {
            last = Some(name);
        } else {
            match last {
                Some(l) => behind.entry(l).or_default().push(name.clone()),
                None => front.push(name.clone()),
            }
        }
    }
    let mut out = front;
    for name in sorted {
        out.push(name.clone());
        out.extend(behind.remove(name).unwrap_or_default());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{ModRule, Repo, Source};

    fn member(name: &str, version: &str, tag: &str, file_id: i64) -> Member {
        Member {
            name: name.into(),
            version: version.into(),
            source: Source {
                tag: tag.into(),
                mod_id: 7,
                file_id,
                logical_filename: name.into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn rule(source: Reference, kind: &str, reference: Reference) -> ModRule {
        ModRule {
            source,
            kind: kind.into(),
            reference,
        }
    }

    fn tag(t: &str) -> Reference {
        Reference {
            tag: t.into(),
            ..Default::default()
        }
    }

    fn named(n: &str, version: &str) -> Reference {
        Reference {
            logical_file_name: n.into(),
            version_match: version.into(),
            ..Default::default()
        }
    }

    #[test]
    fn resolves_references_by_the_best_evidence() {
        let m = Manifest {
            mods: vec![
                member("Main", "1", "a", 1),
                member("Patch", "1", "b", 2),
                member("Twice", "1", "c", 3),
                member("Twice", "2", "d", 4),
            ],
            mod_rules: vec![
                rule(tag("b"), "after", tag("a")),
                rule(named("Twice", "2+prefer"), "before", named("Main", "*")),
                // The tag is unknown, the file is not.
                rule(
                    Reference {
                        tag: "other".into(),
                        repo: Repo {
                            mod_id: "7".into(),
                            file_id: "3".into(),
                        },
                        ..Default::default()
                    },
                    "after",
                    Reference {
                        file_expression: "Pat*".into(),
                        ..Default::default()
                    },
                ),
                // Two mods have this name.
                rule(named("Twice", "*"), "after", tag("a")),
                rule(tag("gone"), "after", tag("a")),
                rule(tag("a"), "requires", tag("b")),
            ],
            ..Default::default()
        };
        let r = rules(&m);
        assert_eq!(r.edges, [(0, 1), (3, 0), (1, 2)]);
        assert_eq!(r.unresolved, 2);
    }

    #[test]
    fn keeps_the_manifest_order_where_no_rule_applies() {
        assert_eq!(sort(4, &[]).order, [0, 1, 2, 3]);
        assert_eq!(sort(4, &[(3, 1)]).order, [0, 2, 3, 1]);
    }

    #[test]
    fn drops_the_weakest_rule_of_a_cycle() {
        let s = sort(4, &[(0, 1), (1, 2), (2, 0), (2, 3)]);
        assert_eq!(s.order, [0, 1, 2, 3]);
        assert_eq!(s.dropped, [(2, 0)]);
        // A mod behind a cycle does not lose its own rule.
        let s = sort(3, &[(2, 0), (1, 2), (2, 1)]);
        assert_eq!(s.dropped, [(2, 1)]);
        assert_eq!(s.order, [1, 2, 0]);
    }

    #[test]
    fn finds_pairs_without_a_chain_of_rules() {
        assert_eq!(
            unordered(4, &[(0, 1), (1, 2)], &[(0, 2), (2, 0), (0, 3)]),
            [(0, 3)]
        );
    }

    #[test]
    fn keeps_what_the_user_moved() {
        // 3 was moved between 0 and 1.
        let user = moved_by_user(&[0, 1, 2, 3], &[0, 3, 1, 2]);
        assert_eq!(user, [(0, 3), (3, 1)]);
        assert_eq!(sort(4, &user).order, [0, 2, 3, 1]);
        assert!(moved_by_user(&[2, 0, 1], &[2, 0, 1]).is_empty());
    }

    #[test]
    fn arranges_names_by_the_users_moves_first() {
        let v = |s: &str| s.split(' ').map(str::to_string).collect::<Vec<_>>();
        let p = |a: &str, b: &str| (a.to_string(), b.to_string());
        // d was moved behind a; x is not part of it, and e is gone.
        let user = users_moves(
            &v("a b c d e"),
            &v("a x d b c"),
            &[p("a", "c"), p("c", "a")],
        );
        assert_eq!(user, [p("a", "d"), p("d", "b"), p("a", "c")]);
        let sorted = arrange(&v("a b c d"), &user, &[(0, 1), (1, 2), (2, 3)]);
        assert_eq!(sorted.order, [0, 3, 1, 2]);
        assert_eq!(sorted.dropped, [(2, 3)]);
    }

    #[test]
    fn other_mods_stay_behind_their_neighbour() {
        let v = |s: &str| s.split(' ').map(str::to_string).collect::<Vec<_>>();
        assert_eq!(merge(&v("x a y b c z"), &v("c a b d")), v("x c z a y b d"));
    }

    #[test]
    fn matches_patterns() {
        assert!(glob(b"Sky*1.?", b"SkyUI 1.2"));
        assert!(!glob(b"Sky*1.?", b"SkyUI 1.23x"));
        assert!(glob(b"*", b""));
    }
}
