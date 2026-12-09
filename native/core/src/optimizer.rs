//! The card-count optimizer (port of `mtgcalc.analysis.optimizer`, port stage 5,
//! FR-50 – FR-54, MATH §10), single-threaded (Python's thread batching only changes
//! timing; with one worker it evaluates exactly the same points in the same order).
//!
//! The web app shares the work between several workers with [`solve`]: given the values
//! worked out so far, the search either finishes or stops at the next batch of points it
//! would evaluate and names the missing ones ([`Step::Need`]); [`evaluate`] works them
//! out anywhere. The answer is the same as [`optimize`]'s, evaluation count included.
//!
//! Vocabulary: a *point* assigns a count to every variable; the *cap* is the most cards
//! the variables may use together; a *slice* is every point with one total; *monotone*
//! means adding a copy of a variable (removing a filler card) never lowers P.

use std::collections::HashMap;

use crate::analysis::{exact_values_with, prepare};
use crate::api::DrawMemory;
use crate::error::{validation, Error, Result};
use crate::model::conditions::Cond;
use crate::model::deck::Card;
use crate::model::{
    Condition, Deck, GameConfig, MulliganConfig, Op, Query, Scenario, Selector, Zone,
};
use crate::probability::Fraction;

/// Name of the cards that belong to no category (Python's `FILLER_NAME`).
pub const FILLER: &str = "(other)";

/// A category whose count the optimizer chooses, within `lo..=hi`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Variable {
    name: String,
    lo: u64,
    hi: u64,
    tags: Vec<String>,
}

impl Variable {
    /// # Errors
    /// A validation error unless `0 <= lo <= hi` (Python's message).
    pub fn new(name: &str, lo: i64, hi: i64, tags: Vec<String>) -> Result<Self> {
        match (u64::try_from(lo), u64::try_from(hi)) {
            (Ok(lo), Ok(hi)) if lo <= hi => Ok(Variable {
                name: name.to_owned(),
                lo,
                hi,
                tags,
            }),
            _ => Err(validation(
                format!("variable[{name}]"),
                "requires 0 <= lo <= hi",
            )),
        }
    }
}

/// A category with a fixed count (Python's `Category`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Category {
    count: u64,
    tags: Vec<String>,
}

impl Category {
    /// # Errors
    /// A validation error for a negative count.
    pub fn new(count: i64, tags: Vec<String>) -> Result<Self> {
        let count = u64::try_from(count)
            .map_err(|_| validation("category.count", "must be non-negative"))?;
        Ok(Category { count, tags })
    }
}

/// What to optimize.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Objective {
    /// Fewest copies of the one variable reaching the target.
    MinCount,
    /// Highest probability within the cap.
    MaxProbability,
    /// Smallest total whose best split reaches the target.
    MinTotal,
}

/// An optimization problem over category counts (Python's `OptimizeProblem`).
#[derive(Clone, Debug)]
pub struct OptimizeProblem {
    /// Cards in the library.
    pub deck_size: u64,
    /// The categories whose counts are chosen.
    pub variables: Vec<Variable>,
    /// The question (no `given`).
    pub query: Query,
    /// Categories with fixed counts.
    pub fixed: Vec<(String, Category)>,
    /// How many cards are seen when.
    pub game: GameConfig,
    /// The mulligan, if modelled.
    pub mulligan: Option<MulliganConfig>,
    /// What to optimize.
    pub objective: Objective,
    /// The target probability (required for `MinCount` and `MinTotal`).
    pub target: Option<Fraction>,
    /// Most cards the variables may use together (besides the room left by `fixed`).
    pub budget: Option<u64>,
    /// Largest number of candidates searched exhaustively.
    pub exhaustive_limit: u64,
    /// Overrides the syntactic monotonicity test.
    pub assume_monotone: Option<bool>,
}

/// Python's `OptimizeProblem.__post_init__` checks, in order.
///
/// # Errors
/// A validation error naming the first problem.
pub fn validate(p: &OptimizeProblem, workers: Option<i64>, budget: Option<i64>) -> Result<()> {
    if p.variables.is_empty() {
        return Err(validation(
            "optimize.variables",
            "at least one variable is required",
        ));
    }
    let mut names: Vec<&str> = p.variables.iter().map(|v| v.name.as_str()).collect();
    names.extend(p.fixed.iter().map(|(n, _)| n.as_str()));
    let mut sorted = names.clone();
    sorted.sort_unstable();
    sorted.dedup();
    if sorted.len() != names.len() {
        return Err(validation(
            "optimize.variables",
            "category names must be unique",
        ));
    }
    if matches!(p.objective, Objective::MinCount | Objective::MinTotal) && p.target.is_none() {
        let name = if p.objective == Objective::MinCount {
            "min_count"
        } else {
            "min_total"
        };
        return Err(validation(
            "optimize.target",
            format!("required for objective {name}"),
        ));
    }
    if p.objective == Objective::MinCount && p.variables.len() != 1 {
        return Err(validation(
            "optimize.variables",
            "min_count takes exactly one variable",
        ));
    }
    if p.query.given.is_some() {
        return Err(validation(
            "optimize.query",
            "conditional queries are not supported",
        ));
    }
    if budget.is_some_and(|b| b < 0) {
        return Err(validation("optimize.budget", "must be non-negative"));
    }
    if workers.is_some_and(|w| w < 1) {
        return Err(validation("optimize.workers", "must be at least 1"));
    }
    Ok(())
}

/// The cards being searched over were refused (Python's `InfeasibleError`).
fn infeasible<E: From<Error>>(why: impl Into<String>) -> E {
    Error::Infeasible(why.into()).into()
}

/// Why a search stopped early.
#[derive(Debug)]
enum Halt {
    Failed(Error),
    /// Values to work out before the search can go on (asking searches only).
    Need(Vec<Point>),
}

impl From<Error> for Halt {
    fn from(e: Error) -> Self {
        Halt::Failed(e)
    }
}

/// A search step's result.
type Run<T> = std::result::Result<T, Halt>;

/// Python's `f"{float(p):.2%}"`, from the exact value (ties to even).
fn percent2(p: &Fraction) -> String {
    use num_bigint::BigUint;
    use num_integer::Integer;
    let scaled = p.numerator() * BigUint::from(10_000u32);
    let (q, r) = scaled.div_rem(p.denominator());
    let twice = r * 2u8;
    let q = if twice > *p.denominator() || (twice == *p.denominator() && q.is_odd()) {
        q + 1u8
    } else {
        q
    };
    let (whole, frac) = q.div_rem(&BigUint::from(100u8));
    format!("{whole}.{frac:0>2}%")
}

/// A count for every variable, in order.
pub type Point = Vec<u64>;

impl OptimizeProblem {
    /// The cap: the room left after the fixed categories, further limited by the budget.
    #[must_use]
    pub fn max_total(&self) -> u64 {
        let room = self
            .deck_size
            .saturating_sub(self.fixed.iter().map(|(_, c)| c.count).sum());
        self.budget.map_or(room, |b| room.min(b))
    }

    /// Python's `build_deck` (`Deck.from_counts`): fixed categories, then the variables,
    /// one card each with its own name as a tag, then the filler.
    fn deck(&self, counts: &[u64]) -> Result<Deck> {
        let mut cats: Vec<(&str, u64, &[String])> = self
            .fixed
            .iter()
            .map(|(n, c)| (n.as_str(), c.count, c.tags.as_slice()))
            .collect();
        for (v, &c) in self.variables.iter().zip(counts) {
            cats.push((&v.name, c, &v.tags));
        }
        let total: u64 = cats.iter().map(|(_, c, _)| c).sum();
        if total > self.deck_size {
            return Err(validation(
                "categories",
                format!("total {total} exceeds deck size {}", self.deck_size),
            ));
        }
        let mut cards = Vec::new();
        for (name, count, tags) in cats {
            if count > 0 {
                let mut all: Vec<String> = vec![name.to_owned()];
                all.extend(tags.iter().cloned());
                cards.push(Card::new(
                    name,
                    i64::try_from(count).unwrap_or(i64::MAX),
                    &all,
                    Zone::Library,
                )?);
            }
        }
        if self.deck_size > total {
            let rest = i64::try_from(self.deck_size - total).unwrap_or(i64::MAX);
            cards.push(Card::new(
                FILLER,
                rest,
                &[FILLER.to_owned()],
                Zone::Library,
            )?);
        }
        Deck::new(cards)
    }

    /// Whether adding a copy of `var` can never lower P (sufficient test, MATH §10.2).
    fn is_monotone(&self, var: &Variable) -> Result<bool> {
        if let Some(assumed) = self.assume_monotone {
            return Ok(assumed);
        }
        if self.mulligan.is_some() {
            return Ok(false);
        }
        let mut tags = vec![var.name.clone()];
        tags.extend(var.tags.iter().cloned());
        let var_card = Card::new(&var.name, 1, &tags, Zone::Library)?;
        let filler = Card::new(FILLER, 1, &[FILLER.to_owned()], Zone::Library)?;
        Ok(monotone(&self.query.condition, true, &var_card, &filler))
    }
}

/// Whether a leaf's selector reads `var` or the filler.
fn reads(c: &Condition, var: &Card, filler: &Card) -> bool {
    let hit = |s: &Selector| s.matches(var) || s.matches(filler);
    match &c.0 {
        Cond::Compare { sel, .. } | Cond::Between { sel, .. } => hit(sel),
        Cond::Assignable(ds) => ds.iter().any(|d| hit(&d.sel)),
        _ => false,
    }
}

fn reads_anywhere(c: &Condition, var: &Card, filler: &Card) -> bool {
    reads(c, var, filler)
        || c.children()
            .into_iter()
            .any(|ch| reads_anywhere(ch, var, filler))
}

/// Python's `is_monotone.ok`: is `c` non-decreasing (positive) / non-increasing in var?
fn monotone(c: &Condition, positive: bool, var: &Card, filler: &Card) -> bool {
    match &c.0 {
        Cond::Compare { sel, op, .. } => {
            if sel.matches(filler) {
                return false;
            }
            !sel.matches(var) || (positive && matches!(op, Op::Ge | Op::Gt))
        }
        Cond::Between { sel, .. } => !sel.matches(filler) && !sel.matches(var),
        Cond::Assignable(ds) => {
            if ds.iter().any(|d| d.sel.matches(filler)) {
                return false;
            }
            positive || !ds.iter().any(|d| d.sel.matches(var))
        }
        Cond::And(items) | Cond::Or(items) | Cond::AtLeast(_, items) => {
            items.iter().all(|i| monotone(i, positive, var, filler))
        }
        Cond::Not(item) => monotone(item, !positive, var, filler),
        Cond::Implies(a, b) => {
            monotone(a, !positive, var, filler) && monotone(b, positive, var, filler)
        }
        Cond::At(_, item) => monotone(item, positive, var, filler),
        Cond::Const(_) => true,
        Cond::Xor(..) | Cond::Exactly(..) => !reads_anywhere(c, var, filler),
    }
}

/// Points within the bounds with sum `<= cap` (and `== total` if given), in Python's
/// order, pruning branches that cannot reach the required sum.
fn points(vs: &[Variable], cap: u64, total: Option<u64>) -> Vec<Point> {
    let n = vs.len();
    let mut walk = PointWalk {
        vs,
        lo_rest: (0..=n)
            .map(|i| vs[i..].iter().map(|v| v.lo).sum())
            .collect(),
        hi_rest: (0..=n)
            .map(|i| vs[i..].iter().map(|v| v.hi).sum())
            .collect(),
        bound: total.map_or(cap, |t| cap.min(t)),
        total,
        x: vec![0; n],
        out: Vec::new(),
    };
    walk.visit(0, 0);
    walk.out
}

/// Depth-first enumeration state for [`points`].
struct PointWalk<'a> {
    vs: &'a [Variable],
    lo_rest: Vec<u64>,
    hi_rest: Vec<u64>,
    bound: u64,
    total: Option<u64>,
    x: Point,
    out: Vec<Point>,
}

impl PointWalk<'_> {
    fn visit(&mut self, i: usize, used: u64) {
        if i == self.vs.len() {
            self.out.push(self.x.clone());
            return;
        }
        for c in self.vs[i].lo..=self.vs[i].hi {
            let s = used + c;
            if s + self.lo_rest[i + 1] > self.bound {
                break;
            }
            if self.total.is_some_and(|t| s + self.hi_rest[i + 1] < t) {
                continue;
            }
            self.x[i] = c;
            self.visit(i + 1, s);
        }
    }
}

/// How many points [`points`] yields, by dynamic programming over the sum.
fn count_points(vs: &[Variable], cap: u64, total: Option<u64>) -> u128 {
    let mut ways: HashMap<u64, u128> = HashMap::from([(0, 1)]);
    for v in vs {
        let mut next: HashMap<u64, u128> = HashMap::new();
        for (&s, &w) in &ways {
            for c in v.lo..=v.hi {
                if s + c > cap {
                    break;
                }
                *next.entry(s + c).or_insert(0) += w;
            }
        }
        ways = next;
    }
    match total {
        Some(t) => ways.get(&t).copied().unwrap_or(0),
        None => ways.values().sum(),
    }
}

/// Python's `_rank`: higher P, then fewer cards, then smaller counts first.
fn better(a: (&Point, &Fraction), b: (&Point, &Fraction)) -> bool {
    use std::cmp::Ordering;
    match a.1.cmp(b.1) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => {
            let (sa, sb): (u64, u64) = (a.0.iter().sum(), b.0.iter().sum());
            if sa != sb {
                return sa < sb;
            }
            a.0 < b.0
        }
    }
}

/// Memoized P(point).
struct Memo<'a> {
    problem: &'a OptimizeProblem,
    limit: usize,
    /// The points the search has used, with their values: the evaluation count and the
    /// frontier come from here.
    values: HashMap<Point, Fraction>,
    /// Values worked out elsewhere, taken before computing.
    known: HashMap<Point, Fraction>,
    /// Stop with [`Halt::Need`] instead of computing a batch with missing values (a
    /// lone missing value is computed: sharing it would gain nothing).
    ask: bool,
    /// The values an asking search computed.
    fresh: Vec<(Point, Fraction)>,
    /// Ways to draw, shared by every point (they overlap a lot between nearby decks).
    draws: DrawMemory,
}

impl<'a> Memo<'a> {
    fn new(problem: &'a OptimizeProblem, limit: usize) -> Self {
        Memo {
            problem,
            limit,
            values: HashMap::new(),
            known: HashMap::new(),
            ask: false,
            fresh: Vec::new(),
            draws: DrawMemory::default(),
        }
    }

    /// Called before evaluating every point of `batch`: an asking search stops here and
    /// names the points it does not have yet, if there are several, so they can be worked
    /// out together.
    fn need(&self, batch: &[Point]) -> Run<()> {
        if !self.ask {
            return Ok(());
        }
        let missing: Vec<Point> = batch
            .iter()
            .filter(|p| !self.values.contains_key(*p) && !self.known.contains_key(*p))
            .cloned()
            .collect();
        if missing.len() < 2 {
            Ok(())
        } else {
            Err(Halt::Need(missing))
        }
    }

    fn eval(&mut self, point: &Point) -> Run<Fraction> {
        if let Some(p) = self.values.get(point) {
            return Ok(p.clone());
        }
        let p = if let Some(p) = self.known.remove(point) {
            p
        } else {
            let p = self.compute(point)?;
            if self.ask {
                self.fresh.push((point.clone(), p.clone()));
            }
            p
        };
        self.values.insert(point.clone(), p.clone());
        Ok(p)
    }

    /// P(point), worked out here.
    fn compute(&mut self, point: &[u64]) -> Result<Fraction> {
        let pr = self.problem;
        let scenario = Scenario {
            deck: pr.deck(point)?,
            game: pr.game.clone(),
            mulligan: pr.mulligan.clone(),
        };
        let prep = prepare(
            &scenario,
            &[("p".to_owned(), pr.query.condition.clone())],
            pr.query.turn,
            &[],
        )?;
        exact_values_with(&prep, self.limit, &mut self.draws)?
            .into_iter()
            .next()
            .ok_or_else(|| Error::Invalid("no output".into()))
    }

    /// The first point with the highest value (Python's `max(..., key=value)`).
    fn best_of(&mut self, moves: &[Point]) -> Run<Option<(Point, Fraction)>> {
        self.need(moves)?;
        let mut best: Option<(Point, Fraction)> = None;
        for m in moves {
            let v = self.eval(m)?;
            if best.as_ref().map_or(true, |(_, b)| v > *b) {
                best = Some((m.clone(), v));
            }
        }
        Ok(best)
    }
}

/// The optimizer's answer (Python's `OptimizeResult`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OptimizeResult {
    /// The chosen count of each variable.
    pub counts: Vec<(String, u64)>,
    /// P at the chosen counts.
    pub probability: Fraction,
    /// Whether the answer is proven best (exhaustive search or monotone bisection).
    pub proven_optimal: bool,
    /// Distinct points evaluated.
    pub evaluations: usize,
    /// The 20 best points evaluated, best first.
    pub frontier: Vec<(Vec<(String, u64)>, Fraction)>,
}

/// Where [`solve`] got to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// The answer, and the chance with one card fewer if asked for (`None` when the
    /// answer is already the lowest count tried).
    Done(OptimizeResult, Option<Fraction>),
    /// The search needs more values before it can go on.
    Need {
        /// The values to work out, with [`evaluate`].
        points: Vec<Point>,
        /// The values computed here.
        known: Vec<(Point, Fraction)>,
    },
}

/// Solves `problem` (Python's `optimize` with one worker).
///
/// # Errors
/// [`Error::Infeasible`] when no assignment can work (Python's messages); validation and
/// engine errors.
pub fn optimize(problem: &OptimizeProblem, limit: usize) -> Result<OptimizeResult> {
    match solve(problem, limit, false, None)? {
        Step::Done(result, _) => Ok(result),
        Step::Need { .. } => Err(Error::Invalid("a search that computes never asks".into())),
    }
}

/// Solves `problem` like [`optimize`], with `known` values worked out elsewhere.
///
/// Without `known` every value is computed here and the step is always [`Step::Done`].
/// With `known` the search stops at the first batch with several values it does not have
/// and returns [`Step::Need`] (lone values it computes). Calling again with the batch's
/// values added (from [`evaluate`]) and the computed ones carries on; the final answer
/// is [`optimize`]'s, whatever extra values `known` holds. Known values are trusted, not
/// checked.
///
/// With `one_fewer` the step also gives the chance with one card fewer than the answer
/// (the desktop app's `_one_fewer`).
///
/// # Errors
/// As [`optimize`]; [`Error::Invalid`] for `one_fewer` without exactly one variable.
pub fn solve(
    problem: &OptimizeProblem,
    limit: usize,
    one_fewer: bool,
    known: Option<Vec<(Point, Fraction)>>,
) -> Result<Step> {
    if one_fewer && problem.variables.len() != 1 {
        return Err(Error::Invalid(
            "one fewer needs exactly one variable".to_owned(),
        ));
    }
    let mut f = Memo::new(problem, limit);
    if let Some(known) = known {
        f.known = known.into_iter().collect();
        f.ask = true;
    }
    let step = search(problem, &mut f).and_then(|result| {
        let fewer = match (result.counts.as_slice(), problem.variables.as_slice()) {
            ([(_, chosen)], [var]) if one_fewer && *chosen > var.lo => {
                Some(f.eval(&vec![chosen - 1])?)
            }
            _ => None,
        };
        Ok(Step::Done(result, fewer))
    });
    match step {
        Ok(step) => Ok(step),
        Err(Halt::Need(points)) => Ok(Step::Need {
            points,
            known: f.fresh,
        }),
        Err(Halt::Failed(e)) => Err(e),
    }
}

/// The value of each point, in order: what [`Step::Need`] asks for.
///
/// # Errors
/// A validation error for a point outside the variables' bounds; engine errors (the
/// first failing point's).
pub fn evaluate(
    problem: &OptimizeProblem,
    points: &[Point],
    limit: usize,
) -> Result<Vec<Fraction>> {
    let vs = &problem.variables;
    for point in points {
        let fits = point.len() == vs.len()
            && point
                .iter()
                .zip(vs)
                .all(|(&c, v)| (v.lo..=v.hi).contains(&c));
        if !fits {
            return Err(validation(
                "evaluate",
                format!("{point:?} is not a count for each variable within its bounds"),
            ));
        }
    }
    let mut f = Memo::new(problem, limit);
    points.iter().map(|p| f.compute(p)).collect()
}

/// The search proper, on `f`.
fn search(problem: &OptimizeProblem, f: &mut Memo<'_>) -> Run<OptimizeResult> {
    if problem.variables.iter().map(|v| v.lo).sum::<u64>() > problem.max_total() {
        return Err(infeasible(
            "the variables' lower bounds already exceed the cap",
        ));
    }
    let (best, proven) = match problem.objective {
        Objective::MinCount => min_count(problem, f)?,
        Objective::MaxProbability => max_probability(problem, f)?,
        Objective::MinTotal => min_total(problem, f)?,
    };
    let label = |c: &Point| -> Vec<(String, u64)> {
        problem
            .variables
            .iter()
            .zip(c)
            .map(|(v, &n)| (v.name.clone(), n))
            .collect()
    };
    let mut ranked: Vec<(&Point, &Fraction)> = f.values.iter().collect();
    ranked.sort_by(|a, b| {
        if better(*a, *b) {
            std::cmp::Ordering::Less
        } else if better(*b, *a) {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });
    let frontier = ranked
        .iter()
        .take(20)
        .map(|(c, p)| (label(c), (*p).clone()))
        .collect();
    let probability = f.eval(&best)?;
    Ok(OptimizeResult {
        counts: label(&best),
        probability,
        proven_optimal: proven,
        evaluations: f.values.len(),
        frontier,
    })
}

fn all_monotone(problem: &OptimizeProblem) -> Result<bool> {
    for v in &problem.variables {
        if !problem.is_monotone(v)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn min_count(problem: &OptimizeProblem, f: &mut Memo<'_>) -> Run<(Point, bool)> {
    let var = &problem.variables[0];
    let target = problem.target.clone().unwrap_or_else(Fraction::zero);
    let (mut lo, mut hi) = (var.lo, var.hi.min(problem.max_total()));
    if problem.is_monotone(var)? {
        let top = f.eval(&vec![hi])?;
        if top < target {
            return Err(infeasible(format!(
                "even {hi} copies reach only {}",
                percent2(&top)
            )));
        }
        while lo < hi {
            let mid = (lo + hi) / 2;
            if f.eval(&vec![mid])? >= target {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        return Ok((vec![lo], true));
    }
    for c in lo..=hi {
        if f.eval(&vec![c])? >= target {
            return Ok((vec![c], true));
        }
    }
    Err(infeasible("no count in the range reaches the target"))
}

fn best_on(problem: &OptimizeProblem, f: &mut Memo<'_>, total: Option<u64>) -> Run<(Point, bool)> {
    let (vs, cap) = (&problem.variables, problem.max_total());
    let n = count_points(vs, cap, total);
    if n == 0 {
        return Err(infeasible("no assignment satisfies the bounds"));
    }
    if n <= u128::from(problem.exhaustive_limit) {
        let all = points(vs, cap, total);
        f.need(&all)?;
        let mut best: Option<(Point, Fraction)> = None;
        for p in all {
            let v = f.eval(&p)?;
            if best
                .as_ref()
                .map_or(true, |(bp, bv)| better((&p, &v), (bp, bv)))
            {
                best = Some((p, v));
            }
        }
        return best
            .map(|(p, _)| (p, true))
            .ok_or_else(|| infeasible("no assignment satisfies the bounds"));
    }
    Ok((local_search(problem, f, total)?, false))
}

fn max_probability(problem: &OptimizeProblem, f: &mut Memo<'_>) -> Run<(Point, bool)> {
    if all_monotone(problem)? {
        let full = problem
            .max_total()
            .min(problem.variables.iter().map(|v| v.hi).sum());
        return best_on(problem, f, Some(full));
    }
    best_on(problem, f, None)
}

fn min_total(problem: &OptimizeProblem, f: &mut Memo<'_>) -> Run<(Point, bool)> {
    let target = problem.target.clone().unwrap_or_else(Fraction::zero);
    let mut lo: u64 = problem.variables.iter().map(|v| v.lo).sum();
    let mut hi = problem
        .max_total()
        .min(problem.variables.iter().map(|v| v.hi).sum());
    let mut proven = true;
    let best = |f: &mut Memo<'_>, total: u64, proven: &mut bool| -> Run<Point> {
        let (point, exact) = best_on(problem, f, Some(total))?;
        *proven = *proven && exact;
        Ok(point)
    };
    if all_monotone(problem)? {
        let top = best(f, hi, &mut proven)?;
        let top_p = f.eval(&top)?;
        if top_p < target {
            return Err(infeasible(format!(
                "even a total of {hi} reaches only {}",
                percent2(&top_p)
            )));
        }
        let mut answer = top;
        while lo < hi {
            let mid = (lo + hi) / 2;
            let point = best(f, mid, &mut proven)?;
            if f.eval(&point)? >= target {
                hi = mid;
                answer = point;
            } else {
                lo = mid + 1;
            }
        }
        return Ok((answer, proven));
    }
    for total in lo..=hi {
        let point = best(f, total, &mut proven)?;
        if f.eval(&point)? >= target {
            return Ok((point, proven));
        }
    }
    Err(infeasible(
        "no assignment within the bounds reaches the target",
    ))
}

fn bump(x: &[u64], i: usize, up: bool) -> Point {
    let mut y = x.to_vec();
    y[i] = if up { y[i] + 1 } else { y[i] - 1 };
    y
}

/// Python's `_local_search`: greedy ascent from the lower bounds, then "move one card
/// from variable j to variable i" steps until nothing improves.
fn local_search(problem: &OptimizeProblem, f: &mut Memo<'_>, total: Option<u64>) -> Run<Point> {
    let vs = &problem.variables;
    let cap = total.unwrap_or_else(|| problem.max_total());
    let mut x: Point = vs.iter().map(|v| v.lo).collect();
    while x.iter().sum::<u64>() < cap {
        let moves: Vec<Point> = (0..vs.len())
            .filter(|&i| x[i] < vs[i].hi)
            .map(|i| bump(&x, i, true))
            .collect();
        let Some((next, value)) = f.best_of(&moves)? else {
            break;
        };
        if total.is_none() && value <= f.eval(&x)? {
            break;
        }
        x = next;
    }
    if let Some(t) = total {
        if x.iter().sum::<u64>() != t {
            return Err(infeasible(format!(
                "cannot reach a total of {t} within the bounds"
            )));
        }
    }
    loop {
        let mut moves = Vec::new();
        for i in 0..vs.len() {
            for j in 0..vs.len() {
                if i != j && x[i] < vs[i].hi && x[j] > vs[j].lo {
                    moves.push(bump(&bump(&x, i, true), j, false));
                }
            }
        }
        let Some((next, value)) = f.best_of(&moves)? else {
            return Ok(x);
        };
        if value <= f.eval(&x)? {
            return Ok(x);
        }
        x = next;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tag(t: &str) -> Selector {
        Selector::tag(t).unwrap()
    }

    fn problem(
        objective: Objective,
        vars: Vec<Variable>,
        cond: Condition,
        target: Option<(u64, u64)>,
    ) -> OptimizeProblem {
        OptimizeProblem {
            deck_size: 60,
            variables: vars,
            query: Query::new(cond, None, 4).unwrap(),
            fixed: vec![],
            game: GameConfig::default(),
            mulligan: None,
            objective,
            target: target.map(|(n, d)| Fraction::new(n.into(), d.into())),
            budget: None,
            exhaustive_limit: 5000,
            assume_monotone: None,
        }
    }

    #[test]
    fn min_count_finds_the_fewest_lands_by_bisection() {
        let p = problem(
            Objective::MinCount,
            vec![Variable::new("land", 14, 30, vec![]).unwrap()],
            Condition::compare(tag("land"), Op::Ge, 4).unwrap(),
            Some((8, 10)),
        );
        let r = optimize(&p, 2_000_000).unwrap();
        let n = r.counts[0].1;
        let mut f = Memo::new(&p, 2_000_000);
        assert!(f.eval(&vec![n]).unwrap() >= Fraction::new(8u8.into(), 10u8.into()));
        assert!(f.eval(&vec![n - 1]).unwrap() < Fraction::new(8u8.into(), 10u8.into()));
        assert!(r.proven_optimal);
    }

    #[test]
    fn monotonicity_follows_python() {
        let land = Variable::new("land", 0, 10, vec![]).unwrap();
        let ge = Condition::compare(tag("land"), Op::Ge, 4).unwrap();
        let le = Condition::compare(tag("land"), Op::Le, 4).unwrap();
        let other = Condition::compare(tag(FILLER), Op::Ge, 1).unwrap();
        let p = |c: Condition| problem(Objective::MaxProbability, vec![land.clone()], c, None);
        assert!(p(ge.clone()).is_monotone(&land).unwrap());
        assert!(!p(le.clone()).is_monotone(&land).unwrap());
        // Python's test is sufficient, not exact: "<=" never counts, even negated.
        assert!(!p(Condition::not(le)).is_monotone(&land).unwrap());
        assert!(!p(other).is_monotone(&land).unwrap());
        assert!(!p(Condition::xor(ge.clone(), Condition::constant(true)))
            .is_monotone(&land)
            .unwrap());
        assert!(p(Condition::implies(Condition::constant(true), ge))
            .is_monotone(&land)
            .unwrap());
    }

    #[test]
    fn points_and_counts_agree() {
        let vs = vec![
            Variable::new("a", 1, 4, vec![]).unwrap(),
            Variable::new("b", 0, 3, vec![]).unwrap(),
        ];
        for cap in 0..9 {
            assert_eq!(
                points(&vs, cap, None).len() as u128,
                count_points(&vs, cap, None)
            );
            for t in 0..9 {
                let ps = points(&vs, cap, Some(t));
                assert_eq!(
                    ps.len() as u128,
                    count_points(&vs, cap, Some(t)),
                    "cap {cap} total {t}"
                );
                assert!(ps.iter().all(|p| p.iter().sum::<u64>() == t));
            }
        }
    }

    const LIMIT: usize = 2_000_000;

    /// The web app's shared search: ask with what is known, work out what is needed in
    /// `workers` pieces, repeat.
    fn shared(p: &OptimizeProblem, one_fewer: bool, workers: usize) -> Result<Step> {
        let mut known = HashMap::new();
        loop {
            let given = known.clone().into_iter().collect();
            match solve(p, LIMIT, one_fewer, Some(given))? {
                Step::Need {
                    points,
                    known: fresh,
                } => {
                    assert!(points.len() >= 2);
                    for (point, v) in fresh {
                        assert!(known.insert(point, v).is_none(), "computed twice");
                    }
                    for piece in points.chunks(points.len().div_ceil(workers)) {
                        for (point, v) in piece.iter().zip(evaluate(p, piece, LIMIT)?) {
                            assert!(known.insert(point.clone(), v).is_none(), "asked twice");
                        }
                    }
                }
                done @ Step::Done(..) => return Ok(done),
            }
        }
    }

    #[test]
    fn a_shared_search_gives_the_same_answer() {
        let ge = |n| Condition::compare(tag("land"), Op::Ge, n).unwrap();
        let le = |n| Condition::compare(tag("land"), Op::Le, n).unwrap();
        let ramp = Condition::compare(tag("ramp"), Op::Ge, 1).unwrap();
        let land = || Variable::new("land", 14, 30, vec![]).unwrap();
        let two = || {
            vec![
                Variable::new("land", 16, 26, vec![]).unwrap(),
                Variable::new("ramp", 0, 8, vec![]).unwrap(),
            ]
        };
        let both = Condition::and(vec![ge(3), ramp]).unwrap();
        let mixed = Condition::and(vec![both.clone(), le(5)]).unwrap();
        let mut cases = vec![
            problem(Objective::MinCount, vec![land()], ge(4), Some((8, 10))),
            problem(Objective::MinCount, vec![land()], le(1), Some((1, 10))),
            problem(Objective::MinCount, vec![land()], ge(9), Some((99, 100))),
            problem(Objective::MaxProbability, vec![land()], mixed.clone(), None),
            problem(Objective::MaxProbability, two(), both.clone(), None),
            problem(Objective::MaxProbability, two(), mixed.clone(), None),
            problem(Objective::MinTotal, two(), both.clone(), Some((6, 10))),
            problem(Objective::MinTotal, two(), mixed.clone(), Some((5, 10))),
            problem(Objective::MinTotal, two(), both, Some((99, 100))),
        ];
        let mut local = problem(Objective::MaxProbability, two(), mixed, None);
        local.exhaustive_limit = 0;
        cases.push(local);
        let mut bad = problem(Objective::MinCount, vec![land()], ge(4), Some((1, 2)));
        bad.fixed = vec![("big".into(), Category::new(40, vec![]).unwrap())];
        cases.push(bad);
        for (i, p) in cases.iter().enumerate() {
            let one_fewer = p.variables.len() == 1;
            let alone = solve(p, LIMIT, one_fewer, None);
            for workers in [1, 2, 3] {
                assert_eq!(
                    shared(p, one_fewer, workers),
                    alone,
                    "case {i}, {workers} workers"
                );
            }
            if let Ok(Step::Done(r, fewer)) = alone {
                let c = r.counts.first().map_or(0, |(_, c)| *c);
                let lowest = p.variables.first().map_or(0, |v| v.lo);
                let expected = (one_fewer && c > lowest)
                    .then(|| evaluate(p, &[vec![c - 1]], LIMIT).unwrap().remove(0));
                assert_eq!(fewer, expected, "case {i}: one fewer");
            }
        }
    }

    #[test]
    fn asking_stops_at_the_first_batch() {
        let p = problem(
            Objective::MaxProbability,
            vec![
                Variable::new("land", 16, 26, vec![]).unwrap(),
                Variable::new("ramp", 0, 8, vec![]).unwrap(),
            ],
            Condition::compare(tag("land"), Op::Le, 20).unwrap(),
            None,
        );
        let slice = points(&p.variables, p.max_total(), None);
        assert!(slice.len() > 2);
        let step = solve(&p, LIMIT, false, Some(vec![])).unwrap();
        assert_eq!(
            step,
            Step::Need {
                points: slice,
                known: vec![]
            }
        );
    }

    #[test]
    fn lone_values_are_computed_and_handed_back() {
        let mut p = problem(
            Objective::MaxProbability,
            vec![
                Variable::new("land", 16, 26, vec![]).unwrap(),
                Variable::new("ramp", 0, 8, vec![]).unwrap(),
            ],
            Condition::and(vec![
                Condition::compare(tag("land"), Op::Ge, 3).unwrap(),
                Condition::compare(tag("ramp"), Op::Ge, 1).unwrap(),
                Condition::compare(tag("land"), Op::Le, 6).unwrap(),
            ])
            .unwrap(),
            None,
        );
        p.exhaustive_limit = 0; // step by step from the lower bounds
        let Step::Need { points, known } = solve(&p, LIMIT, false, Some(vec![])).unwrap() else {
            panic!("nothing is known yet");
        };
        assert_eq!(known, vec![]);
        let given = points
            .iter()
            .cloned()
            .zip(evaluate(&p, &points, LIMIT).unwrap())
            .collect();
        let Step::Need { known, .. } = solve(&p, LIMIT, false, Some(given)).unwrap() else {
            panic!("one step is not the whole search");
        };
        let start: Point = vec![16, 0];
        let value = evaluate(&p, std::slice::from_ref(&start), LIMIT)
            .unwrap()
            .remove(0);
        assert_eq!(known, vec![(start, value)]);
    }

    #[test]
    fn extra_known_values_change_nothing() {
        let p = problem(
            Objective::MinCount,
            vec![Variable::new("land", 14, 30, vec![]).unwrap()],
            Condition::compare(tag("land"), Op::Ge, 4).unwrap(),
            Some((8, 10)),
        );
        let every: Vec<Point> = (14..=30).map(|n| vec![n]).collect();
        let known = every
            .iter()
            .cloned()
            .zip(evaluate(&p, &every, LIMIT).unwrap())
            .collect();
        let Step::Done(r, fewer) = solve(&p, LIMIT, true, Some(known)).unwrap() else {
            panic!("everything was known");
        };
        assert_eq!(
            Step::Done(r.clone(), fewer),
            solve(&p, LIMIT, true, None).unwrap()
        );
        assert!(r.evaluations < every.len());
    }

    #[test]
    fn evaluate_takes_only_points_within_the_bounds() {
        let p = problem(
            Objective::MaxProbability,
            vec![Variable::new("land", 14, 30, vec![]).unwrap()],
            Condition::compare(tag("land"), Op::Ge, 4).unwrap(),
            None,
        );
        for bad in [vec![13], vec![31], vec![], vec![20, 1]] {
            let e = evaluate(&p, &[vec![20], bad], LIMIT).unwrap_err();
            assert!(matches!(e, Error::Validation { ref field, .. } if field == "evaluate"));
        }
        let v = evaluate(&p, &[vec![20], vec![14]], LIMIT).unwrap();
        assert!(v[0] > v[1]);
    }

    #[test]
    fn infeasible_targets_are_reported_like_python() {
        let p = problem(
            Objective::MinCount,
            vec![Variable::new("land", 18, 20, vec![]).unwrap()],
            Condition::compare(tag("land"), Op::Ge, 7).unwrap(),
            Some((99, 100)),
        );
        let e = optimize(&p, 2_000_000).unwrap_err();
        assert!(
            matches!(&e, Error::Infeasible(m) if m.starts_with("even 20 copies reach only ") && m.ends_with('%'))
        );
        assert_eq!(percent2(&Fraction::new(1u8.into(), 8u8.into())), "12.50%");
        assert_eq!(percent2(&Fraction::new(1u8.into(), 3u8.into())), "33.33%");
    }
}
