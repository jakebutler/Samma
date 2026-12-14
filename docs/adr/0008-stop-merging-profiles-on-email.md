# Stop merging people on email or display name

Four sites used to blend two voices into one: the email fallback in profile lookup, the email-collision merge in upsert, the email-collision merge when attaching an email, and an exact display-name match. Those stop. Two people may share an email and a display name; only an explicit person id selects who is updated.
