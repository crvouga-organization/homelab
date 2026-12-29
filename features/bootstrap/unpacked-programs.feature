Feature: Converge unpacks a program again that a power cut damaged
  Files written just before the power goes can come back empty or not at all.
  The browser or the CI runner of a worker then looks installed and cannot
  run. Converge compares what it unpacked with the archive every time.

  @linux @ansible @slow
  Scenario: A damaged file makes converge unpack the archive again, once
    Then converge brings these programs back to what their archives hold:
      | program        | after the power cut | unpacked again |
      | browser        | nothing is damaged  | no             |
      | browser        | a file is empty     | yes            |
      | browser        | a file is missing   | yes            |
      | Actions runner | nothing is damaged  | no             |
      | Actions runner | a file is empty     | yes            |
      | Actions runner | a file is missing   | yes            |
