import type { Dispatch, ReactNode } from "react";

import type { Action } from "../app/state.ts";
import type { FormState } from "../forms/model.ts";
import type { FieldId } from "../forms/parse.ts";
import { HINTS, STEPS } from "../text/copy.ts";
import { ProblemText, TextField, type Problem } from "./Field.tsx";
import { MulliganSettings } from "./MulliganSettings.tsx";

interface Props {
  readonly form: FormState;
  readonly names: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly dispatch: Dispatch<Action>;
  readonly problem: (field: FieldId) => Problem | undefined;
  readonly touch: (field: FieldId) => void;
}

export function PlayStep({ form, names, labels, dispatch, problem, touch }: Props): ReactNode {
  return (
    <section aria-labelledby="play-title" className="step c2">
      <h2 id="play-title">{STEPS.play}</h2>
      <fieldset className="field">
        <legend>Do you go first?</legend>
        <p className="hint" id="go-first-hint">
          {HINTS.goFirst}
        </p>
        <div className="buttons">
          {([true, false] as const).map((value) => (
            <label key={String(value)} className="radio">
              <input
                type="radio"
                name="go-first"
                checked={form.goFirst === value}
                aria-describedby="go-first-hint"
                onChange={() => {
                  dispatch({ type: "goFirst", value });
                }}
              />
              {value ? "Yes, I go first (no draw on turn 1)" : "No, I draw on turn 1"}
            </label>
          ))}
        </div>
      </fieldset>
      <TextField
        id="draws"
        field="drawsPerTurn"
        label="Cards you draw each turn"
        hint={HINTS.draws}
        value={form.drawsPerTurn}
        numeric
        size="small"
        problem={problem("drawsPerTurn")}
        onBlur={() => {
          touch("drawsPerTurn");
        }}
        onChange={(value) => {
          dispatch({ type: "drawsPerTurn", value });
        }}
      />
      <div className="field">
        <h3 className="group-heading" id="draw-on-label">
          Turns where you draw a different number
        </h3>
        <p className="hint" id="draw-on-hint">
          {HINTS.drawOn}
        </p>
        <ol className="goal" aria-labelledby="draw-on-label" aria-describedby="draw-on-hint">
          {form.drawRows.map((row, i) => {
            const turnP = problem(`draw:${row.id}:turn`);
            const cardsP = problem(`draw:${row.id}:cards`);
            const n = String(i + 1);
            return (
              <li key={row.id} className="goal-line" data-row={row.id}>
                <div className="line" role="group" aria-label={`Different draw, line ${n}`}>
                  <span>On turn</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    className="small"
                    aria-label={`Different draw ${n}: which turn`}
                    data-field={`draw:${row.id}:turn`}
                    value={row.turn}
                    aria-invalid={turnP ? true : undefined}
                    aria-describedby={turnP?.id}
                    onBlur={() => {
                      touch(`draw:${row.id}:turn`);
                    }}
                    onChange={(e) => {
                      dispatch({ type: "drawRowChanged", id: row.id, patch: { turn: e.target.value } });
                    }}
                  />
                  <span>I draw</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    className="small"
                    aria-label={`Different draw ${n}: how many cards`}
                    data-field={`draw:${row.id}:cards`}
                    value={row.cards}
                    aria-invalid={cardsP ? true : undefined}
                    aria-describedby={cardsP?.id}
                    onBlur={() => {
                      touch(`draw:${row.id}:cards`);
                    }}
                    onChange={(e) => {
                      dispatch({ type: "drawRowChanged", id: row.id, patch: { cards: e.target.value } });
                    }}
                  />
                  <span>cards</span>
                  <button
                    type="button"
                    className="remove"
                    aria-label={`Remove different draw line ${n}`}
                    onClick={() => {
                      dispatch({ type: "drawRowRemoved", id: row.id });
                    }}
                  >
                    ×
                  </button>
                </div>
                <ProblemText problem={turnP} />
                <ProblemText problem={cardsP} />
              </li>
            );
          })}
        </ol>
        <button
          type="button"
          id="add-draw-row"
          className="add"
          onClick={() => {
            dispatch({ type: "drawRowAdded" });
          }}
        >
          + Add a turn
        </button>
      </div>
      <MulliganSettings
        form={form}
        names={names}
        labels={labels}
        dispatch={dispatch}
        problem={problem}
        touch={touch}
      />
    </section>
  );
}
