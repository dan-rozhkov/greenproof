// Поддельный пример формы файла тестов (сочинён нами, не данные бенчмарка).
test.setup("sign in to Demo", { sessions: ["demo-admin"] }, async ({ app, screen }) => {
  await app.open("/login");
  await screen.getByLabel("Password").fill("fake-secret-pass");
});

test("Demo: first flow", { session: "demo-admin" }, async ({ app, agent }) => {
  await app.open("/items");
  await agent.act('Open the "Alpha" item and press \'Save\'.');
  const { names } = await agent.extract("Names of all items.", { schema: z.object({ names: z.array(z.string()) }) });
  await agent.assert(
    "The list shows alpha " +
      'and nothing else.',
    { explore: true },
  );
});

test("Demo: second flow", { session: "demo-admin" }, async ({ app, agent }) => {
  await app.open("/other");
  await agent.act("Delete the beta item.");
});
