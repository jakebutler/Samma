-- Device hello already returns this field. Advertise the enrollment-capable schema.
update samma.instance set schema_version = 5 where schema_version < 5;
