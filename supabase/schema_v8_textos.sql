-- ============================================================
-- ORTOSTEP — v8: respuestas de WhatsApp que hablan de comodidad, como la página
-- Ejecuta este archivo completo en Supabase → SQL Editor, después de la v4 y la v7.
-- Se puede ejecutar varias veces sin dañar nada. Solo cambia las frases originales: lo que ya hayas
-- editado en el panel (pestaña Respuestas) se queda como lo dejaste.
-- Al final dice cuántas respuestas siguen mencionando lo de antes, para que las revises a mano.
-- ============================================================

update public.bot_respuestas b set respuesta = replace(b.respuesta, c.antes, c.ahora)
from (values
  ('que_es', '2) Un ortesista revisa tu expediente completo y diseña tu corrección.', '2) Las diseñamos a tu medida, para tu comodidad, con todos tus datos.'),
  ('como_pedir', 'contestas el cuestionario y envías tu expediente.', 'contestas unas preguntas y envías tu pedido.'),
  ('que_capturas', 'También marcas dónde te duele y contestas un cuestionario de salud.', 'También marcas dónde sientes presión o incomodidad y nos cuentas cómo se sienten tus pies.'),
  ('captura_mal', 'Después el ortesista revisa todo tu expediente;', 'Después nuestro equipo revisa todos tus datos;'),
  ('cual_elegir', 'Las dos se diseñan desde tu escaneo y las revisa un ortesista.', 'Las dos se diseñan a tu medida, desde tu escaneo y tus datos.'),
  ('tiempos', 'Cuando tu expediente está completo y tu pago confirmado,', 'Cuando tus datos están completos y tu pago confirmado,'),
  ('pago', 'Primero envías tu expediente en la página', 'Primero envías tu pedido en la página'),
  ('codigo_promocion', 'antes de enviar tu expediente.', 'antes de enviar tu pedido.'),
  ('garantia', 'el ortesista revisa tu caso y las ajustamos', 'revisamos tu caso y las ajustamos'),
  ('privacidad', 'Solo los usamos para diseñar,', 'Tus fotos, tus videos y lo que nos cuentas de tus pies solo los usamos para diseñar,')
) as c(clave, antes, ahora)
where b.clave = c.clave and position(c.antes in b.respuesta) > 0;

-- Estas dos cambian completas, solo si la respuesta sigue siendo la original.
update public.bot_respuestas set pregunta = '¿Puedo usarlas si tengo diabetes o algún problema en la piel de mis pies?',
  respuesta = 'Consulta antes a tu médico. Si tienes diabetes, poca sensibilidad o algún problema en la piel de tus pies, una plantilla puede rozarte o lastimarte sin que lo notes. Si tu médico está de acuerdo, dínoslo al hacer tu pedido para tomarlo en cuenta en el diseño. No las uses si tienes heridas abiertas, úlceras o cambios de color en la piel. Son plantillas de comodidad: no son un tratamiento ni sustituyen la consulta médica.'
where clave = 'diabetes' and respuesta = 'Sí. Si marcas diabetes en tu cuestionario, el ortesista usa materiales más suaves, reparte mejor las presiones en las zonas de riesgo y te da un seguimiento más cercano. Importante: si tienes heridas abiertas, úlceras, cambios de color o pérdida importante de sensibilidad, primero consulta a tu médico; en esos casos una valoración presencial es indispensable.';

update public.bot_respuestas set
  respuesta = 'Son plantillas y calzado de comodidad, diseñados con tus datos; no sustituyen la consulta, el diagnóstico ni el tratamiento médico. En la página marcas dónde sientes presión o incomodidad y nos cuentas lo que debamos tomar en cuenta. Con diabetes, poca sensibilidad, dolor intenso o algún problema en la piel de tus pies, consulta antes a tu médico. No las uses si tienes heridas abiertas, úlceras o cambios de color en la piel.'
where clave = 'no_medico' and respuesta = 'Son productos de confort y soporte, diseñados con tu expediente; no sustituyen la consulta, el diagnóstico ni el tratamiento médico. En la página marcas dónde te duele y cuentas tu historial para que el ortesista lo tome en cuenta. Con dolor intenso, heridas o pérdida de sensibilidad, primero consulta a tu médico.';

update public.bot_respuestas set pregunta = '¿Qué hacen con mis fotos y mis datos?' where clave = 'privacidad' and pregunta = '¿Qué hacen con mis fotos y mis datos de salud?';

select count(*) as respuestas, count(*) filter (where pregunta || ' ' || respuesta ~* 'ortesista|expediente|pie diab|te duele|cuestionario|tu correcci|tu historial') as por_revisar,
  coalesce(string_agg(clave, ', ') filter (where pregunta || ' ' || respuesta ~* 'ortesista|expediente|pie diab|te duele|cuestionario|tu correcci|tu historial'), 'ninguna') as cuales
from public.bot_respuestas;
