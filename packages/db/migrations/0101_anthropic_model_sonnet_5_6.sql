-- 0101_anthropic_model_sonnet_5_6.sql
-- Newer Sonnet at the same price. A saved model moves only when it is still the old default, so an operator's own choice is kept.
alter table ai_provider_config alter column anthropic_model set default 'claude-sonnet-5-6';
update ai_provider_config set anthropic_model = 'claude-sonnet-5-6', updated_at = now() where id = 1 and anthropic_model = 'claude-sonnet-5';
