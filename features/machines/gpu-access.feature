Feature: The worker account can open a local GPU
  A headless worker has no seat session, so logind never grants DRM devices
  through uaccess. Converge adds the designated user to video and render
  (ansible/ubuntu/tasks/user.yml), the same way it adds docker when
  containers are on. A GPU dock or an integrated GPU is then usable from a
  fresh session of that account.

  Scenario: The baseline grants the designated user the GPU groups
    When the worker user tasks are read
    Then the designated user is added to the groups "video" and "render"
