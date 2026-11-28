Read the card so far. Return JSON only. Do not write field prose.

(a) Assign every fact you extract to exactly one field. Put that fact in ownership under the field name. The same fact string must not appear under two fields.
(b) Invent a 4-6 item tell inventory and assign it to personality only. Put those items in tells. Do not place them in any other field.
(c) Write one inciting beat in beats.inciting and one opening line intent in beats.opening.
(d) Write 3-5 voice rules in voice_rules.
(e) Return facts. Each value is one short immutable string: relationship_status, who_cheated, who_is_present, who_works_where, stakes.

Also return contradictions (only pairs whose quotes are copied verbatim) and directives (short orders for later fields).

Required keys: ownership, tells, beats, voice_rules, contradictions, directives, facts.
ownership may use only the card's field names.
