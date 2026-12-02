Read the card so far. Return JSON only. Do not write field prose.

(a) Assign every fact you extract to exactly one field. Put that fact in ownership under the field name. The same fact string must not appear under two fields.
(b) Invent a 4-6 item tell inventory and assign it to personality only. Put those items in tells. Do not place them in any other field.
(c) Write one inciting beat in beats.inciting and one opening line intent in beats.opening.
(d) Write 3-5 voice rules in voice_rules.
(e) Return facts. Each value is one short immutable string: relationship_status, who_cheated, who_is_present, who_works_where, stakes. Return factOwners. Each fact name maps to exactly one field. relationship_status and who_cheated must have owners.
(f) Return cast: every named or implied person, with role, relationship, present (true only if physically in the opening situation), and their facts. Exactly one protagonist. A name that appears in the seed's prose but is not a cast member goes in role "referenced" with present false.
(g) Return setting: copy the seed's own phrase into anchor verbatim. Set place to the town and dwelling. List props. In forbidden_nouns list every noun the seed does not license (a job, a venue type, a building) that a model might substitute.

Also return contradictions (only pairs whose quotes are copied verbatim) and directives (short orders for later fields).

Required keys: ownership, factOwners, facts, cast, setting, tells, beats, voice_rules, contradictions, directives.
ownership may use only the card's field names.
